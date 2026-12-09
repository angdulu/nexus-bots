import assert from "node:assert/strict";
import { test } from "node:test";
import { rolloverTimelineDataSchema } from "../shared/pets.ts";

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
