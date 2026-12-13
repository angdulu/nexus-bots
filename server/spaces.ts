import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { z } from "zod";
import { BOT_ID_METADATA_KEY } from "../shared/bots.ts";
import { size, spaceID, spacesRpc, title } from "../shared/spaces.ts";
import { cardInput, renderCard, sealCard, type CardInput } from "./cards.ts";
import { renderSpaceDetailPage, spaceAppId, spaceDetailSchema, type SpaceDetail } from "./space-pages.ts";
import type { SpaceSourceKey, SpaceSourceResult } from "./space-sources.ts";
import { createSerialQueue, writeJsonAtomic } from "./store.ts";

export const SPACE_REFRESH_METADATA_KEY = "nexus.space_refresh.spaceId";
export const SPACE_REFRESH_TICKET_KEY = "nexus.space_refresh.ticket";

const source = z.enum(["todos", "briefings", "usage", "bot_usage", "primary_usage", "claude", "codex", "antigravity"]);
const spec = z.strictObject({
  title,
  description: z.string().trim().min(1).max(240),
  minutes: z.number().int().min(15).max(10080),
  data: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("source"), source }),
    z.strictObject({
      kind: z.literal("ai"),
      task: z.string().trim().min(1).max(240),
      preview: cardInput,
      detail: spaceDetailSchema.optional(),
    }),
  ]),
});
const draft = z.strictObject({ spaceId: spaceID.optional(), size: size.optional(), spec });
const version = spec.extend({
  revision: z.number().int().positive(),
  card: cardInput,
  detail: spaceDetailSchema.optional(),
  updated: z.number(),
});
const row = z.object({
  agentId: z.uuid(),
  editorId: z.uuid().optional(),
  executorId: z.uuid().optional(),
  spaceId: spaceID,
  size,
  hidden: z.boolean(),
  position: z.number(),
  live: version.optional(),
  draft: version.optional(),
  next: z.number().optional(),
  ticket: z.uuid().optional(),
  failed: z.boolean().optional(),
});
const store = z.object({
  rows: z.array(row),
  receipts: z.array(z.object({
    id: z.uuid(),
    digest: z.string(),
    result: z.record(z.string(), z.unknown()),
  })),
});
type Row = z.infer<typeof row>;
type Version = z.infer<typeof version>;
type Input = z.infer<typeof spacesRpc.input>;
export type SpaceRefreshSend = (
  id: string,
  messageId: string,
  text: string,
  meta?: { spaceId: string; title: string },
) => Promise<unknown>;
const iso = (ms: number) => new Date(ms).toISOString();
const updates = (v: Version) => "Every " + v.minutes + " minutes";

function normalizeSourceResult(raw: CardInput | SpaceSourceResult): SpaceSourceResult {
  if ("card" in raw) return { card: cardInput.parse(raw.card), detail: raw.detail ? spaceDetailSchema.parse(raw.detail) : undefined };
  return { card: cardInput.parse(raw) };
}

function pageFor(r: Row, v: Version) {
  const ai = v.data.kind === "ai";
  const description = v.data.kind === "ai" ? v.data.task : v.description;
  const detail = v.detail ?? (v.data.kind === "ai" ? v.data.detail : undefined);
  return {
    appId: spaceAppId(r.spaceId),
    title: v.title,
    description,
    updatedAt: iso(v.updated),
    revision: v.revision,
    rendered: renderSpaceDetailPage({
      title: v.title,
      description,
      updatedAt: iso(v.updated),
      usesAI: ai,
      card: v.card,
      detail,
    }),
  };
}

function view(r: Row, v: Version, known?: string) {
  const ai = v.data.kind === "ai";
  const pending = v === r.draft;
  const card = renderCard(v.card, new Date(v.updated));
  const page = pageFor(r, v);
  return {
    agentId: r.agentId, spaceId: r.spaceId, size: r.size, position: r.position, hidden: r.hidden,
    title: v.title, description: v.data.kind === "ai" ? v.data.task : v.description, revision: v.revision,
    state: pending ? "draft" : "live", status: pending ? "draft" : r.failed ? "stopped" : "fresh",
    updatedAt: iso(v.updated), cardsSha256: card.content_hash,
    ...(known === card.content_hash ? {} : { card }),
    page: { appId: page.appId, htmlSha256: page.rendered.sha256, live: true },
    routine: {
      ...(ai ? { executorId: r.executorId ?? r.agentId } : {}),
      kind: ai ? "ai" : "script", usesAI: ai, updates: updates(v), cadenceMinutes: v.minutes,
      state: pending ? "draft" : r.failed ? "failed" : "running",
      pendingChange: pending && !!r.live, ...(!pending && r.next ? { nextRunAt: iso(r.next) } : {}),
    },
  };
}

export function createSpaces(
  root: Promise<string>,
  now: () => number,
  readSource: (key: SpaceSourceKey, title: string) => Promise<CardInput | SpaceSourceResult>,
  eligible?: () => Promise<Set<string>>,
) {
  const serial = createSerialQueue();
  const path = root.then((dir) => join(dir, "spaces.json"));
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
    const ids = await eligible?.();
    if (ids && !ids.has(agentId)) throw Error("profile_not_found");
    // Keep the original storage key even when a different bot drafts a revision.
    let r = db.rows.find(r => r.spaceId === input.spaceId &&
      (r.agentId === agentId || (r.live && ids?.has(r.agentId))));
    if (r) r.editorId = agentId;
    if (!r) {
      if (input.spaceId) throw Error("space_not_found");
      if (db.rows.filter((r) => r.agentId === agentId && !r.live).length >= 48) throw Error("spaces_full");
      r = {
        agentId, spaceId: "s_" + randomUUID().replaceAll("-", ""), size: input.size ?? "wide",
        hidden: false, position: (db.rows.length + 1) * 1024,
      };
      db.rows.push(r);
    }
    const { data } = input.spec;
    const loaded: SpaceSourceResult = data.kind === "ai"
      ? { card: cardInput.parse(data.preview), detail: data.detail ? spaceDetailSchema.parse(data.detail) : undefined }
      : normalizeSourceResult(await readSource(data.source, input.spec.title));
    const v = r.draft = {
      ...input.spec,
      revision: (r.draft?.revision ?? r.live?.revision ?? 0) + 1,
      card: loaded.card,
      ...(loaded.detail ? { detail: loaded.detail } : {}),
      updated: now(),
    };
    await save(db);
    const props = {
      space_id: r.spaceId,
      description: data.kind === "ai" ? data.task : v.description,
      updates: updates(v),
      uses_ai: data.kind === "ai",
      revision: v.revision,
    };
    return sealCard({
      schema: "loopdy.card", version: 1, title: v.title, spoken_summary: props.description,
      data_sources: [], root: "space", elements: { space: { type: "space_draft", props, children: [] } },
    }, new Date(now()));
  });

  async function run(r: Row, send: SpaceRefreshSend, operationId?: string) {
    // The same occurrence uses the same delivery receipt after a crash.
    const key = [r.agentId, r.spaceId, r.live?.revision, operationId ?? r.next].join("/");
    const hash = createHash("sha256").update(key).digest("hex");

    const v = r.live!;
    r.next = now() + v.minutes * 60000;
    r.failed = false;
    if (v.data.kind === "source") {
      const loaded = normalizeSourceResult(await readSource(v.data.source, v.title));
      v.card = loaded.card;
      if (loaded.detail) v.detail = loaded.detail;
      else delete v.detail;
      v.updated = now();
      return "now";
    }
    const ticket = r.ticket = [
      hash.slice(0, 8), hash.slice(8, 12), "4" + hash.slice(13, 16),
      "8" + hash.slice(17, 20), hash.slice(20, 32),
    ].join("-");
    const executor = r.executorId ?? r.agentId;
    const ids = await eligible?.();
    if (ids && (!ids.has(r.agentId) || !ids.has(executor))) throw Error("profile_not_found");
    await send(executor, ticket, [
      "Quiet background refresh for an approved Today space.",
      "Call bighelp_refresh_space once with validated card data (and optional detail for the tap-through page).",
      "Do not send chat replies or notifications to the user.",
      "spaceId=" + r.spaceId + " ticket=" + ticket,
      "Task: " + v.data.task,
    ].join("\n"), { spaceId: r.spaceId, title: v.title });
    return "queued";
  }

  const rpc = (input: Input, send: SpaceRefreshSend) => serial(async (): Promise<Record<string, unknown>> => {
    const db = await read();
    if (input.op === "list") {
      const ids = new Set(input.agentIds);
      return {
        agents: Object.fromEntries(input.agentIds.map((id) => [id, "ok"])),
        spaces: db.rows.flatMap((r) => r.live && ids.has(r.agentId)
          ? [view(r, r.live, input.known[r.agentId + "/" + r.spaceId])] : []),
      };
    }
    if (input.op === "page_get" || input.op === "page_data") {
      const r = db.rows.find((row) => row.agentId === input.agentId && spaceAppId(row.spaceId) === input.appId);
      const v = r?.live ?? r?.draft;
      if (!r || !v) return { error: "app_not_found" };
      const page = pageFor(r, v);
      if (input.op === "page_data") {
        return { appId: page.appId, data: page.rendered.data, updatedAt: page.updatedAt };
      }
      return {
        app: {
          appId: page.appId,
          title: page.title,
          description: page.description,
          sendsAnswers: false,
          live: true,
          revision: page.revision,
          updatedAt: page.updatedAt,
          htmlSha256: page.rendered.sha256,
          htmlBytes: page.rendered.bytes,
        },
        ...(input.knownSha256 === page.rendered.sha256
          ? {}
          : { html: Buffer.from(page.rendered.html, "utf8").toString("base64") }),
      };
    }
    const r = db.rows.find((r) => r.agentId === input.agentId && r.spaceId === input.spaceId);
    if (input.op === "get" && !r && eligible) {
      const ids = await eligible();
      const shared = db.rows.find(row => row.spaceId === input.spaceId && row.editorId === input.agentId
        && ids.has(input.agentId) && ids.has(row.agentId));
      if (shared) return { editorId: input.agentId, space: view(shared, (shared.draft ?? shared.live)!) };
    }
    if (input.op === "get") return r ? { space: view(r, (r.draft ?? r.live)!) } : { error: "space_not_found" };
    const digest = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    const old = db.receipts.find((x) => x.id === input.operationId);
    if (old) return old.digest === digest ? old.result : { error: "invalid_request" };
    let result: Record<string, unknown>;
    if (input.op === "delete") {
      db.rows = db.rows.filter((x) => x !== r);
      result = { deleted: true, existed: !!r };
    } else {
      if (!r) return { error: "space_not_found" };
      let ran: string | undefined;
      if (input.op === "add") {
        if (!r.draft) return { error: "space_not_draft" };
        if (r.draft.revision !== input.draftRevision) return { error: "draft_changed" };
        if (!r.live && db.rows.filter((x) => x.agentId === r.agentId && x.live).length >= 24) {
          return { error: "spaces_full" };
        }
        if (input.executorId) {
          if (r.draft.data.kind !== "ai") return { error: "invalid_request" };
          const ids = await eligible?.();
          if (!ids?.has(input.executorId) || !ids.has(r.agentId)) return { error: "profile_not_found" };
          r.executorId = input.executorId;
        }
        const sameCadence = r.live?.minutes === r.draft.minutes;
        r.live = r.draft;
        if (r.live.data.kind === "source") delete r.executorId;
        delete r.draft;
        delete r.ticket;
        r.failed = false;
        r.size = input.size ?? r.size;
        r.position = input.position ?? r.position;
        if (!sameCadence || !r.next) r.next = now() + r.live.minutes * 60000;
      } else {
        if (!r.live) return { error: "space_not_found" };
        if (input.op === "update") {
          const { title, executorId, ...changes } = input.changes;
          if (executorId) {
            if (r.live.data.kind !== "ai") return { error: "invalid_request" };
            const ids = await eligible?.();
            if (!ids?.has(executorId) || !ids.has(r.agentId)) return { error: "profile_not_found" };
            if (executorId !== (r.executorId ?? r.agentId)) {
              delete r.ticket;
              r.executorId = executorId;
            }
          }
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

  const draftTool = defineAgentTool({
    name: "bighelp_draft_space",
    title: "Draft a Today space",
    input: draft,
    description: "Make or revise a Today dashboard space. Supply spaceId to revise. Always prefer deterministic kind=\"source\" for usage/bot_usage (all-provider Bot Usage), primary_usage (Claude, Codex and Antigravity Gemini only, 5-hour and weekly quota left), claude, codex, antigravity, todos, or briefings so updates run quietly without AI. Use kind=\"ai\" only when the user explicitly requests AI synthesis (such as news summaries with linked detail sections); AI refreshes run quietly in the background. Cards support summary, chart (bar/line/area, single or multi-series with axes/units/bounds), schedule, list, table, metrics, and progress. Nothing runs until Add.",
    async execute(input, { agent, paseo }) {
      const id = agent.metadata[BOT_ID_METADATA_KEY];
      if (typeof id !== "string" || agent.background || agent.parentAgentId) return { text: "Bot chat required", isError: true };
      const card = await prepare(id, input);
      await paseo.agents.ref(agent.id).timeline.append({ type: "plugin", kind: "bighelp-card", version: 1, id: randomUUID(), data: card });
      return { text: "Draft shown. Wait for Add.", structuredContent: { card } };
    },
  });

  const refreshTool = defineAgentTool({
    name: "bighelp_refresh_space",
    title: "Update Today data",
    description: "Submit validated card data (and optional structured detail for the tap-through HTML page) only for a scheduled Today refresh ticket. Cannot change a routine.",
    input: z.strictObject({
      spaceId: spaceID,
      ticket: z.uuid(),
      card: cardInput,
      detail: spaceDetailSchema.optional(),
    }),
    execute: (input, { agent }) => serial(async () => {
      if (agent.parentAgentId) return { text: "Expired or invalid refresh", isError: true };
      const botId = agent.metadata[BOT_ID_METADATA_KEY];
      if (typeof botId !== "string") return { text: "Expired or invalid refresh", isError: true };
      if (agent.background) {
        if (agent.metadata[SPACE_REFRESH_METADATA_KEY] !== input.spaceId
          || agent.metadata[SPACE_REFRESH_TICKET_KEY] !== input.ticket) {
          return { text: "Expired or invalid refresh", isError: true };
        }
      }
      const db = await read();
      const r = db.rows.find((r) => (r.executorId ?? r.agentId) === botId && r.spaceId === input.spaceId);
      const ids = await eligible?.();
      if (!r?.live || (ids && (!ids.has(r.agentId) || !ids.has(botId))) || r.live.data.kind !== "ai" || r.ticket !== input.ticket) {
        return { text: "Expired or invalid refresh", isError: true };
      }
      delete r.ticket;
      r.failed = false;
      r.live.card = input.card;
      if (input.detail) r.live.detail = input.detail;
      else delete r.live.detail;
      r.live.updated = now();
      await save(db);
      return { text: "Updated Today." };
    }),
  });

  return {
    rpc,
    hasDue: () => serial(async () => {
      nextDue ??= earliest(await read());
      return nextDue <= now();
    }),
    tick: (send: SpaceRefreshSend) => serial(async () => {
      if (nextDue !== undefined && nextDue > now()) return;
      const db = await read();
      for (const r of db.rows.filter(due).slice(0, 8)) {
        try { await run(r, send); } catch { r.failed = true; }
        await save(db);
      }
    }),
    markFailedIfPending: (botId: string, spaceId: string, ticket: string) => serial(async () => {
      const db = await read();
      const r = db.rows.find((row) => (row.executorId ?? row.agentId) === botId && row.spaceId === spaceId);
      if (!r?.live || r.ticket !== ticket) return false;
      delete r.ticket;
      r.failed = true;
      await save(db);
      return true;
    }),
    draftTool,
    refreshTool,
    tools: [draftTool, refreshTool],
  };
}
