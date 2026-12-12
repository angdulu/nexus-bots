import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { aggregateUsage, parseUsageLines, readUsageHistory } from "../server/usage.ts";
import { USAGE_HISTORY_MS, usageRpc } from "../shared/usage.ts";

const now = Date.parse("2026-12-10T10:00:00Z");
const hour = 60 * 60 * 1000;
const iso = (time) => new Date(time).toISOString();

function line(fields = {}) {
  return JSON.stringify({
    ts: iso(now - hour), sourceId: "claude", label: "Session", remainingPct: 80,
    resetsAt: iso(now + hour), durationSeconds: 18_000, fetchedAt: iso(now - hour),
    status: "available", ...fields,
  });
}

function providers(...lines) {
  return aggregateUsage(parseUsageLines(lines.join("\n")), now);
}

test("ignores malformed lines, unknown sources and invalid timestamps, and handles nulls and unknown statuses", () => {
  const rows = parseUsageLines([
    "{", "null", "[]", "123", line({ sourceId: "other" }), line({ ts: null }),
    line({ label: null, remainingPct: null, fetchedAt: null, resetsAt: "bad", durationSeconds: null, status: "new" }),
    line({ remainingPct: null, usedPct: 19, status: null }),
  ].join("\n"));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    ts: now - hour, sourceId: "claude", label: null, remainingPct: null,
    resetsAt: null, durationSeconds: null, fetchedAt: null, status: "unknown",
  });
  assert.equal(rows[1].remainingPct, 81);
  assert.equal(rows[1].status, "unknown");
});

test("uses the latest snapshot per window and sorts short to long", () => {
  const [claude, codex, gemini] = providers(
    line({ ts: iso(now - 10), remainingPct: null }),
    line({ label: "Weekly", durationSeconds: null, remainingPct: 21 }),
    line({ remainingPct: 63 }),
    line({ ts: iso(now), label: null, status: "unavailable" }),
    line({ sourceId: "codex", label: null, status: "not_fetched" }),
    line({ sourceId: "antigravity", label: "Gemini · Weekly", durationSeconds: 604800 }),
    line({ sourceId: "antigravity", label: "Claude and GPT · 5h", durationSeconds: null }),
    line({ ts: iso(now + hour), remainingPct: 12 }),
  );
  assert.equal(claude.status, "unavailable");
  assert.deepEqual(claude.windows.map((quota) => [quota.label, quota.remainingPct]), [["Session", null], ["Weekly", 21]]);
  assert.deepEqual(claude.windows[0].history, [{ ts: now - hour, remainingPct: 63 }]);
  assert.equal(codex.status, "not_fetched");
  assert.deepEqual(codex.windows, []);
  assert.deepEqual(gemini.windows.map((quota) => quota.label), ["Claude and GPT · 5h", "Gemini · Weekly"]);
});

test("keeps the last valid sample of each four-hour bucket over seven days", () => {
  const start = now - USAGE_HISTORY_MS;
  const snapshots = Array.from({ length: 169 }, (_, i) => line({
    ts: iso(start + hour * i), remainingPct: i % 100,
  }));
  const [claude] = providers(
    line({ ts: iso(start - 1) }),
    ...snapshots.reverse(),
    line({ ts: iso(now), remainingPct: 3, status: "unavailable" }),
  );
  const { history } = claude.windows[0];
  assert.equal(history.length, 42);
  assert.deepEqual(history[0], { ts: start + 3 * hour, remainingPct: 3 });
  assert.deepEqual(history.at(-1), { ts: now, remainingPct: 68 });
});

test("reads the active log and correctly named archives, including during rotation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "nexus-usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const active = join(dir, "usage-history.jsonl");
  await writeFile(join(dir, "usage-history.2026-12-10.jsonl"), line({ ts: iso(now - 9 * hour), remainingPct: 66 }));
  await writeFile(join(dir, "usage-history.2026-12-2.jsonl"), line({ ts: iso(now - 13 * hour), remainingPct: 77 }));
  await writeFile(join(dir, "usage-history.2026-12.jsonl"), line({ ts: iso(now - USAGE_HISTORY_MS - 1) }));
  await writeFile(join(dir, "usage-history.backup.jsonl"), line({ ts: iso(now), remainingPct: 0 }));
  const duringRotation = await readUsageHistory(active, now);
  assert.equal(duringRotation.providers[0].windows[0].remainingPct, 66);
  await writeFile(active, line({ remainingPct: 55 }) + "\n{");
  const snapshot = usageRpc.output.parse(await readUsageHistory(active, now));
  assert.deepEqual(snapshot.providers[0].windows[0].history.map((point) => point.remainingPct), [77, 66, 55]);
  assert.equal(snapshot.providers[0].windows[0].remainingPct, 55);
});

test("manual refresh uses source time and rejects cached readings", async t => {
  const { refreshUsage } = await import("../server/usage.ts");
  const root = await mkdtemp(join(tmpdir(), "usage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const result = await refreshUsage(join(root, "data.jsonl"), async () =>
    ["claude", "codex"].map((sourceId, i) => ({
      sourceId, fetchedAt: iso(Date.now() - i * hour),
      report: { status: "available", windows: [{ label: "Weekly", usedPct: 37 }] },
    })));
  const { providers } = usageRpc.output.parse(result);
  assert.equal(providers[0].windows[0].remainingPct, 63);
  assert.equal(providers[1].windows.length, 0);
});

test("overlapping refreshes share a cutoff, retire replaced labels and keep genuine gaps", async t => {
  const { refreshUsage } = await import("../server/usage.ts");
  const dir = await mkdtemp(join(tmpdir(), "usage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "usage.jsonl");
  await writeFile(file, [
    line({ sourceId: "codex", label: "30-day" }),
    line({ sourceId: "antigravity", label: "Gemini · 5h · Disabled" }),
    line({ sourceId: "antigravity", label: "Gemini · Weekly" }),
    line(),
  ].join("\n"));
  let calls = 0;
  const fetch = async () => {
    calls++;
    return [["codex", "5-hour"], ["antigravity", "Gemini · 5h"]].map(([sourceId, label]) => ({
      sourceId, fetchedAt: iso(Date.now()), report: { status: "available", windows: [{ label, usedPct: 50 }] },
    }));
  };
  const [a, b] = await Promise.all([refreshUsage(file, fetch), refreshUsage(file, fetch)]);
  assert.equal(calls, 1);
  assert.equal(a.freshSince, b.freshSince);
  const [claude, codex, gemini] = usageRpc.output.parse(a).providers;
  assert.equal(claude.status, "unavailable");
  assert.equal(claude.windows[0].remainingPct, 80);
  assert.deepEqual(codex.windows.map(w => w.label), ["5-hour"]);
  assert.deepEqual(gemini.windows.map(w => w.label).sort(), ["Gemini · 5h", "Gemini · Weekly"]);
  assert.ok(gemini.windows.find(w => w.label.endsWith("Weekly")).fetchedAt < a.freshSince);
  await refreshUsage(file, fetch);
  assert.equal(calls, 2);
});
