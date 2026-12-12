import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { BOT_ID_METADATA_KEY } from "../shared/bots.ts";
import { size, spaceID, spacesRpc, title } from "../shared/spaces.ts";
import { cardInput, renderCard, sealCard } from "./cards.ts";
import { createSerialQueue, writeJsonAtomic } from "./store.ts";

const source = z.enum(["todos", "briefings", "claude", "codex", "antigravity"]);
const spec = z.strictObject({
  title, description: z.string().trim().min(1).max(240),
  minutes: z.number().int().min(15).max(10080),
  data: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("source"), source }),
    z.strictObject({ kind: z.literal("ai"), task: z.string().trim().min(1).max(240), preview: cardInput }),
  ]),
});
const draft = z.strictObject({ spaceId: spaceID.optional(), size: size.optional(), spec });
const version = spec.extend({ revision: z.number().int().positive(), card: cardInput, updated: z.number() });
const row = z.object({
  agentId: z.uuid(), spaceId: spaceID, size, hidden: z.boolean(), position: z.number(),
  live: version.optional(), draft: version.optional(), next: z.number().optional(),
  ticket: z.uuid().optional(), failed: z.boolean().optional(),
});
const store = z.object({ rows: z.array(row), receipts: z.array(z.object({
  id: z.uuid(), digest: z.string(), result: z.record(z.string(), z.unknown()),
})) });
type Row = z.infer<typeof row>;
type Version = z.infer<typeof version>;
type Card = z.infer<typeof cardInput>;
type Input = z.infer<typeof spacesRpc.input>;
type Send = (id: string, messageId: string, text: string) => Promise<unknown>;
const iso = (ms: number) => new Date(ms).toISOString();
const updates = (v: Version) => "Every " + v.minutes + " minutes";

function view(r: Row, v: Version, known?: string) {
  const ai = v.data.kind === "ai";
  const pending = v === r.draft;
  const card = renderCard(v.card, new Date(v.updated));
  return {
    agentId: r.agentId, spaceId: r.spaceId, size: r.size, position: r.position, hidden: r.hidden,
    title: v.title, description: v.data.kind === "ai" ? v.data.task : v.description, revision: v.revision,
    state: pending ? "draft" : "live", status: pending ? "draft" : r.failed ? "stopped" : "fresh",
    updatedAt: iso(v.updated), cardsSha256: card.content_hash,
    ...(known === card.content_hash ? {} : { card }),
    routine: { kind: ai ? "ai" : "script", usesAI: ai, updates: updates(v), cadenceMinutes: v.minutes,
      state: pending ? "draft" : r.failed ? "failed" : "running",
      pendingChange: pending && !!r.live, ...(!pending && r.next ? { nextRunAt: iso(r.next) } : {}) },
  };
}

export function createSpaces(root: Promise<string>, now: () => number,
  readSource: (key: z.infer<typeof source>, title: string) => Promise<Card>) {
  const serial = createSerialQueue();
  const path = root.then(dir => join(dir, "spaces.json"));
  async function read(): Promise<z.infer<typeof store>> {
    try { return store.parse(JSON.parse(await readFile(await path, "utf8"))); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      return { rows: [], receipts: [] };
    }
  }
  // This plugin is the sole writer. Avoid parsing all saved cards on each scheduler tick.
  let nextDue: number | undefined;
  const earliest = (db: z.infer<typeof store>) =>
    db.rows.reduce((min, r) => Math.min(min, r.next ?? Infinity), Infinity);
  async function save(db: z.infer<typeof store>) {
    await writeJsonAtomic(await path, db);
    nextDue = earliest(db);
  }
  const prepare = (agentId: string, input: z.infer<typeof draft>) => serial(async () => {
    const db = await read();
    let r = db.rows.find(r => r.agentId === agentId && r.spaceId === input.spaceId);
    if (!r) {
      if (input.spaceId) throw Error("space_not_found");
      if (db.rows.filter(r => r.agentId === agentId && !r.live).length >= 48) throw Error("spaces_full");
      r = { agentId, spaceId: "s_" + randomUUID().replaceAll("-", ""), size: input.size ?? "wide",
        hidden: false, position: (db.rows.length + 1) * 1024 };
      db.rows.push(r);
    }
    const { data } = input.spec;
    const card = data.kind === "ai" ? data.preview : await readSource(data.source, input.spec.title);
    const v = r.draft = { ...input.spec, revision: (r.draft?.revision ?? r.live?.revision ?? 0) + 1,
      card: cardInput.parse(card), updated: now() };
    await save(db);
    const props = { space_id: r.spaceId, description: data.kind === "ai" ? data.task : v.description,
      updates: updates(v), uses_ai: data.kind === "ai", revision: v.revision };
    return sealCard({ schema: "loopdy.card", version: 1, title: v.title, spoken_summary: props.description,
      data_sources: [], root: "space", elements: { space: { type: "space_draft", props, children: [] } } }, new Date(now()));
  });

  async function run(r: Row, send: Send, operationId?: string) {
    // The same occurrence uses the same delivery receipt after a crash.
    const key = [r.agentId, r.spaceId, r.live?.revision, operationId ?? r.next].join("/");
    const hash = createHash("sha256").update(key).digest("hex");

    const v = r.live!;
    r.next = now() + v.minutes * 60000;
    r.failed = false;
    if (v.data.kind === "source") {
      v.card = cardInput.parse(await readSource(v.data.source, v.title));
      v.updated = now();
      return "now";
    }
    const ticket = r.ticket = [hash.slice(0, 8), hash.slice(8, 12), "4" + hash.slice(13, 16),
      "8" + hash.slice(17, 20), hash.slice(20, 32)].join("-");
    await send(r.agentId, ticket, [
      "Refresh this approved Today space using bighelp_refresh_space. Return only card data through that tool.",
      "spaceId=" + r.spaceId + " ticket=" + ticket, "Task: " + v.data.task,
    ].join("\n"));
    return "queued";
  }
  const rpc = (input: Input, send: Send) => serial(async (): Promise<Record<string, unknown>> => {
    const db = await read();
    if (input.op === "list") {
      const ids = new Set(input.agentIds);
      return { agents: Object.fromEntries(input.agentIds.map(id => [id, "ok"])),
        spaces: db.rows.flatMap(r => r.live && ids.has(r.agentId)
          ? [view(r, r.live, input.known[r.agentId + "/" + r.spaceId])] : []) };
    }
    const r = db.rows.find(r => r.agentId === input.agentId && r.spaceId === input.spaceId);
    if (input.op === "get") return r ? { space: view(r, (r.draft ?? r.live)!) } : { error: "space_not_found" };
    const digest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const old = db.receipts.find(x => x.id === input.operationId);
    if (old) return old.digest === digest ? old.result : { error: "invalid_request" };
    let result: Record<string, unknown>;
    if (input.op === "delete") {
      db.rows = db.rows.filter(x => x !== r);
      result = { deleted: true, existed: !!r };
    } else {
      if (!r) return { error: "space_not_found" };
      let ran: string | undefined;
      if (input.op === "add") {
        if (!r.draft) return { error: "space_not_draft" };
        if (r.draft.revision !== input.draftRevision) return { error: "draft_changed" };
        if (!r.live && db.rows.filter(x => x.agentId === r.agentId && x.live).length >= 24)
          return { error: "spaces_full" };
        r.live = r.draft;
        delete r.draft;
        delete r.ticket;
        r.failed = false;
        r.size = input.size ?? r.size;
        r.position = input.position ?? r.position;
        r.next = now() + r.live.minutes * 60000;
      } else {
        if (!r.live) return { error: "space_not_found" };
        if (input.op === "update") {
          const { title, ...changes } = input.changes;
          Object.assign(r, changes);
          if (title) r.live.title = title;
        } else {
          try { ran = await run(r, send, input.operationId); }
          catch { return { error: "routine_failed" }; }
        }
      }
      result = { space: view(r, r.live!), ...(ran ? { ran } : {}) };
    }
    db.receipts = [...db.receipts.slice(-63), { id: input.operationId, digest, result }];
    await save(db);
    return result;
  });
  const due = (r: Row) => !!r.live && !!r.next && r.next <= now();
  return {
    rpc,
    hasDue: () => serial(async () => {
      nextDue ??= earliest(await read());
      return nextDue <= now();
    }),
    tick: (send: Send) => serial(async () => {
      if (nextDue !== undefined && nextDue > now()) return;
      const db = await read();
      for (const r of db.rows.filter(due).slice(0, 8)) {
        try { await run(r, send); } catch { r.failed = true; }
        await save(db);
      }
    }),
    tools: [
      defineAgentTool({
        name: "bighelp_draft_space", title: "Draft a Today space", input: draft,
        description: "Make or revise a Today board. Supply spaceId to revise. Prefer source for todos, briefings or provider usage. Only for explicitly requested AI updates use ai with a clear task and preview. Nothing runs until Add. Never duplicate a successful draft.",
        async execute(input, { agent, paseo }) {
          const id = agent.metadata[BOT_ID_METADATA_KEY];
          if (typeof id !== "string" || agent.background || agent.parentAgentId) return { text: "Bot chat required", isError: true };
          const card = await prepare(id, input);
          await paseo.agents.ref(agent.id).timeline.append({ type: "plugin", kind: "bighelp-card", version: 1, id: randomUUID(), data: card });
          return { text: "Draft shown. Wait for Add.", structuredContent: { card } };
        },
      }),
      defineAgentTool({
        name: "bighelp_refresh_space", title: "Update Today data",
        description: "Submit validated card data only for a scheduled Today refresh ticket. Cannot change a routine.",
        input: z.strictObject({ spaceId: spaceID, ticket: z.uuid(), card: cardInput }),
        execute: (input, { agent }) => serial(async () => {
          const db = await read();
          const r = db.rows.find(r => r.agentId === agent.metadata[BOT_ID_METADATA_KEY] && r.spaceId === input.spaceId);
          if (!r?.live || r.live.data.kind !== "ai" || r.ticket !== input.ticket || agent.parentAgentId)
            return { text: "Expired or invalid refresh", isError: true };
          delete r.ticket;
          r.live.card = input.card;
          r.live.updated = now();
          await save(db);
          return { text: "Updated Today." };
        }),
      }),
    ],
  };
}
