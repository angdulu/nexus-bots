# Paseo Bot Memory & Rollover Contract

This document defines bot storage, memory injection, session rollover, and the nightly memory tidy integration.

## 1. Storage Layout (Outside `~/.paseo`)

Root directory: `~/.local/share/nexus-bots/` (override via `NEXUS_BOTS_DIR`).
Permissions: directories `0700`, files `0600`.

```text
~/.local/share/nexus-bots/
  bots.json              # Bot registry & native workspace/agent bindings
  bots.json.lock         # Advisory lockfile (O_CREAT|O_EXCL, 30 s stale / dead-PID recovery)
  memory/
    <slug>.md            # Per-bot durable conversation memory (8 KiB soft / 12 KiB hard cap)
  handoffs/
    <slug>.md            # Transient last-4-turns rollover carry-over (6 KiB cap, agent-scoped)
```

All writes use atomic `<file>.tmp` + `rename()`. Neither `nexus-bots` nor nightly tidy deletes memory files on normal operations.

### `bots.json` fields relevant to memory & rollover

```json
{
  "id": "uuid",
  "slug": "opus",
  "name": "Opus",
  "cwd": "/home/ubuntu/vault",
  "workspaceId": "wks_...",
  "agentId": "agt_...",
  "memoryFile": "opus.md",
  "rolePrompt": "Optional short persona/role instructions",
  "rollover": {
    "enabled": true,
    "lastRolledOverAt": "2026-12-07T18:00:00.000Z"
  }
}
```

- `slug` and `memoryFile` remain stable across bot renames.
- Memory injection, rollover, and `reloadIdleBots` are scoped to registered bot chats.

## 2. Per-Bot Memory File (`memory/<slug>.md`)

- **Format:** UTF-8 Markdown. Recommended sections: `## Role & Tone`, `## Active Threads`, `## Continuity & Context`.
- **Ownership boundary:** holds conversation continuity, active/unfinished threads, and per-bot role/tone only. Shared facts, decisions, project updates, and standing rules belong in the Nexus (`nexus/`). When bot memory conflicts with `nexus/`, **`nexus/` always wins**.
- **Size caps:**
  - **Soft cap:** **8 KiB** (`8,192` UTF-8 bytes) — enforced by the rollover wrap-up prompt and nightly tidy (P4).
  - **Hard injection cap:** **12 KiB** (`12,288` UTF-8 bytes) — enforced in `agent.open.before`. Content exceeding 12 KiB is truncated safely on a UTF-8 line boundary (never splitting multi-byte characters) with a warning footer, keeping total injected memory content strictly `<= 12,288` bytes.

## 3. Rollover Handoff File (`handoffs/<slug>.md`)

- **Purpose:** carries over the last **4 completed** turns (both human `user_message` prompts and `agent_message` / `send_agent_prompt` turns) across a rollover without wasting a model turn.
- **Target-agent scoping header (line 1, mandatory):**
  ```markdown
  <!-- targetAgentId: <new-agent-uuid> -->
  ```
- `agent.open.before` parses this header and injects the handoff body **only** when `request.agentId === targetAgentId`. Any other agent (or missing/mismatched header) ignores the file completely.
- **Size cap:** **6 KiB** (`6,144` UTF-8 bytes), packing from newest turn to oldest so recent turns are preserved first.
- **Filtering:** turns whose user prompt `clientMessageId` or `messageId` starts with `system:rollover:` are excluded from handoffs (and skipped by `paseo-export.js`).
- **Retention & clearing:** `handoffs/<slug>.md` is retained on disk across resumes of `targetAgentId` (not deleted on first open) until the next rollover. Because it is strictly gated by `targetAgentId`, no other agent ever reads it.

## 4. Memory Injection (`agent.open.before`)

`nexus-bots` registers `server.addHook("agent.open.before", ...)` to append bot context via `request.appendSystemPrompt` (works model-independently across Claude, Antigravity, and Codex on create, resume, reload, and cross-provider switches).

### Strict scoping rules

`agent.open.before` returns `undefined` (zero injection) if **any** of the following holds:
- `request.background === true`
- `request.purpose !== "interactive"`
- `request.labels["paseo.parent-agent-id"]` is set (child subagent)
- The chat still carries historical channel-link labels.
- `request.labels["nexus-job"]` or `"paseo.schedule-id"` is set (automated/scheduled job)
- Neither `request.labels["paseo-pets.bot-id"]` nor `request.metadata["paseo-pets.pet-id"]` identifies a registered bot in `bots.json` (or both exist and disagree)

> **Operational note:** Because `nexus-bots` registers `agent.open.before`, running `paseo plugin reload nexus-bots` causes Paseo to reopen idle agents before their next prompt (running turns are not interrupted).

### Messaging after rollover

Native bots use `send_to_bot` with a bot name or slug. The tool resolves the current binding under the same per-bot lock as rollover and queues a prompt with sender attribution. Paseo's plugin SDK exposes neither the MCP finish subscription nor a blocking prompt hook.

For legacy sends to a previous session, `agent.turn.before` is the first turn notification. Paseo has already started the turn. The guard reads the prompt text for that turn from the timeline, forwards it with a durable delivery receipt, and archives the previous session to interrupt its turn. `agent.turn.after` retries when the timeline or delivery was unavailable at turn start. The original session can run or even finish before the guard archives it. Archive waits if there are pending prompts and skips sessions with attached workers because Paseo can archive them along with their parent. A prompt must be visible on the timeline with a matching turn ID to be redirected.

## 5. Rollover Watcher (`agent.turn.after`)

### Context thresholds

Reads `agent.lastUsage.contextWindowUsedTokens` and `agent.lastUsage.contextWindowMaxTokens` (falling back to `providers.listModels` if `contextWindowMaxTokens` is omitted; skips if `contextWindowUsedTokens` is unavailable):

| Context Window (`max`) | Rollover Threshold (`used >=`) |
| --- | --- |
| `<= 200,000` (e.g. 128K, 200K) | `Math.floor(max * 0.78)` (78% — e.g. `156,000` for 200K) |
| `> 200,000` (e.g. 256K, 1M, 1,048,576) | `Math.min(Math.floor(max * 0.80), 200_000)` (`200,000` for 1M) |

### Guards, debounce & error handling

- **Scope:** native bots with `rollover.enabled !== false` only.
- **Debounce:** `5,000 ms` per bot (coalesces back-to-back turn completions).
- **Re-entry lock:** in-memory `rollingOver` set prevents the wrap-up turn's own `agent.turn.after` from re-triggering rollover.
- **Pre-flight checks (re-checked after debounce, right before wrap-up):**
  1. `status === "idle"` (skips/defers if `running` or `initializing`).
  2. `queue.list().items.length === 0` (also re-checked after wrap-up before archiving so a human message typed mid-wrap-up is never lost).
  3. `pendingPermissions.length === 0`.
  4. `backgroundWork.count === 0` and `backgroundWork.runningCount === 0`.
  5. Zero live (`running` / `initializing`, non-archived) child subagents in `agents.list({ includeBackground: true })`.
  If deferred while busy/subagents active, rollover is retried automatically on the next completed turn.
- **Wrap-up prompt:** sent via `agent.run(prompt, { messageId: "system:rollover:wrapup:<uuid>", activeTurnBehavior: "queue", timeoutMs: 180_000 })`.
- **Failure handling:**
  - **Quota / rate-limit / auth error** or **permission request** or **other wrap-up error/timeout:** aborts rollover, leaves the old session intact and unarchived, sets a 30-minute automatic cooldown.
  - **Context overflow error:** old session is wedged; skips wrap-up and proceeds directly to handoff + fresh session swap so the bot unsticks itself.
- **Swap sequence:**
  1. Extract last <= 4 completed turns via `timeline.refetch({ direction: "tail", limit: 24, wholeTurns: true })`.
  2. Pre-generate `newAgentId = randomUUID()` and write `handoffs/<slug>.md` with `<!-- targetAgentId: <newAgentId> -->`.
  3. Create fresh agent in the bot's workspace with `{ agentId: newAgentId }`, inheriting live provider/model/thinking/mode. `agent.open.before` injects memory + handoff automatically.
  4. Append `rollover` v1 timeline dividers (namespaced by Paseo under `pluginId: "nexus-bots"`) on the new agent (`direction: "continued"`) and old agent (`direction: "archived"`, with `"Continue in new session"` button).
  5. Persist `agentId` and `rollover.lastRolledOverAt` in `bots.json`, emit `bot-changes`, then archive the old agent.

### Manual rollover

Disabled by `MANUAL_ROLLOVER_ENABLED`. The following entry points are inactive. Automatic overflow recovery and historical timeline cards remain available.

- Bots sidebar → bot menu → `"Wrap up & roll over"`
- Command Center → `"Wrap up & roll over bot session"` (agent context)
- Slash command → `/rollover` (agent context)
- RPC → `invokePluginRpc("nexus-bots", "bots", { op: "newSession", id, wrapUp: true })`

## 6. `reloadIdleBots` RPC (Nightly Tidy Integration — P4)

After P4 (`scripts/nexus-nightly.cjs`) modifies one or more `memory/<slug>.md` files, it triggers warm idle native bots to reload so `agent.open.before` picks up the tidied memory immediately without interrupting running turns.

Note: Paseo plugin RPC method names must match `/^[a-z][a-z0-9._-]*$/`, so `reloadIdleBots` is exposed as an op on the `pets` RPC:

```js
await daemonClient.invokePluginRpc("nexus-bots", "bots", {
  op: "reloadIdleBots",
  slugs: ["opus"], // optional; omit to reload all idle native bots
});
```

**Response:**
```json
{
  "reloaded": ["opus"],
  "skipped": ["neon"]
}
```

**Guarantees:**
- Reloads only eligible chats bound to registered bots.
- Only calls `agent.reload()` when `status === "idle"`, not currently rolling over, zero pending permissions, zero queued messages, and zero active background work.
- Never interrupts `running` or `initializing` turns, and never wakes `closed` sessions (which naturally run `agent.open.before` on next open).
