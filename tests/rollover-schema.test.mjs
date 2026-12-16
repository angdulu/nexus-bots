import assert from "node:assert/strict";
import { test } from "node:test";
import { rolloverTimelineDataSchema } from "../shared/bots.ts";

test("rollover card accepts a handoff turn without a user prompt", () => {
  const card = {
    direction: "continued",
    botId: "bot",
    botName: "Bot",
    reason: "threshold",
    hostId: "host",
    handoffTurns: 1,
    turns: [{ user: "", assistant: "Scheduled answer" }],
    rolledOverAt: "2026-12-09T00:00:00Z",
  };

  assert.equal(rolloverTimelineDataSchema.safeParse(card).success, true);
  assert.equal(
    rolloverTimelineDataSchema.safeParse({
      ...card,
      turns: [{ user: "", assistant: "" }],
    }).success,
    false,
  );
});

test("cards written by the removed rollover kinds still parse", () => {
  for (const reason of ["threshold", "manual", "overflow", "closed"]) {
    const parsed = rolloverTimelineDataSchema.safeParse({
      direction: "continued", botId: "bot", botName: "Opus", reason,
      previousAgentId: "old", nextAgentId: "new", hostId: "host", handoffTurns: 2,
      usageUsedTokens: 205_000, usageMaxTokens: 1_000_000,
      rolledOverAt: "2026-12-07T18:00:00.000Z", wrapUpSummary: "Saved.",
    });
    assert.equal(parsed.success, true, reason);
  }
});
