# Paseo Bot Memory & Session Recovery Contract

This document defines bot storage, memory injection, context overflow recovery, and the nightly memory tidy integration.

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
    <slug>.md            # Transient last-4-turns recovery carry-over (6 KiB cap, agent-scoped)
```

All writes use atomic `<file>.tmp` + `rename()`. Neither `nexus-bots` nor nightly tidy deletes memory files on normal operations.

### `bots.json` fields relevant to memory & recovery

```json
{
  "id": "uuid",
  "slug": "opus",
  "name": "Opus",
  "cwd": "/home/ubuntu/vault",
  "workspaceId": "wks_...",
  "agentId": "agt_...",
  "memoryFile": "opus.md",
  "rolePrompt": "Optional short persona/role instructions"
}
```

- `slug` and `memoryFile` remain stable across bot renames.
- Memory injection, recovery, and `reloadIdleBots` are scoped to registered bot chats.
- Older entries can carry a `rollover` object from the removed automatic rollover. It is ignored and preserved on save.

## 2. Per-Bot Memory File (`memory/<slug>.md`)

- **Format:** UTF-8 Markdown. Recommended sections: `## Role & Tone`, `## Active Threads`, `## Continuity & Context`.
- **Ownership boundary:** holds conversation continuity, active/unfinished threads, and per-bot role/tone only. Shared facts, decisions, project updates, and standing rules belong in the Nexus (`nexus/`). When bot memory conflicts with `nexus/`, **`nexus/` always wins**.
- **Size caps:**
  - **Soft cap:** **8 KiB** (`8,192` UTF-8 bytes) — enforced by nightly tidy (P4).
  - **Hard injection cap:** **12 KiB** (`12,288` UTF-8 bytes) — enforced in `agent.open.before`. Content exceeding 12 KiB is truncated safely on a UTF-8 line boundary (never splitting multi-byte characters) with a warning footer, keeping total injected memory content strictly `<= 12,288` bytes.

## 3. Recovery Handoff File (`handoffs/<slug>.md`)

- **Purpose:** carries over the last **4 completed** turns (both human `user_message` prompts and `agent_message` / `send_agent_prompt` turns) into the session that replaces an overflowed one.
- **Target-agent scoping header (line 1, mandatory):**
  ```markdown
  <!-- targetAgentId: <new-agent-uuid> -->
  ```
- `agent.open.before` parses this header and injects the handoff body **only** when `request.agentId === targetAgentId`. Any other agent (or missing/mismatched header) ignores the file completely.
- **Size cap:** **6 KiB** (`6,144` UTF-8 bytes), packing from newest turn to oldest so recent turns are preserved first.
- **Filtering:** turns whose user prompt `clientMessageId` or `messageId` starts with `system:rollover:` are excluded from handoffs (and skipped by `paseo-export.js`).
- **Retention & clearing:** `handoffs/<slug>.md` is retained on disk across resumes of `targetAgentId` (not deleted on first open) until the next recovery. Because it is strictly gated by `targetAgentId`, no other agent ever reads it.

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

### Messaging after a session is replaced

Native bots use `send_to_bot` with a bot name or slug. The tool resolves the current binding under the same per-bot lock as recovery and queues a prompt with sender attribution. Paseo's plugin SDK exposes neither the MCP finish subscription nor a blocking prompt hook.

For legacy sends to a previous session, `agent.turn.before` is the first turn notification. Paseo has already started the turn. The guard reads the prompt text for that turn from the timeline, forwards it with a durable delivery receipt, and archives the previous session to interrupt its turn. `agent.turn.after` retries when the timeline or delivery was unavailable at turn start. The original session can run or even finish before the guard archives it. Archive waits if there are pending prompts and skips sessions with attached workers because Paseo can archive them along with their parent. A prompt must be visible on the timeline with a matching turn ID to be redirected.

## 5. Context Overflow Recovery (`agent.turn.after`)

Automatic (threshold) and manual rollover were removed. A bot keeps its session until a turn **fails** with a context overflow error. Completed turns, and quota, auth or other failures, never replace a session.

- **Scope:** the bot's primary native session.
- **Debounce:** `5,000 ms` per bot. An in-memory `rollingOver` set makes sends, queue edits and opens wait or fail with `ROLLOVER_IN_PROGRESS` while a replacement is being made.
- **Checks after the debounce:** the session is idle or failed with no pending permission. Below the hard ceiling (90% of the window, at most 230,000 tokens for windows above 200K) it must also have no background work, queued messages, running workers, or workers active in the last 30 minutes. At the ceiling these do not block. A blocked recovery is tried again when the next turn overflows.
- **Swap sequence:**
  1. Extract the last <= 4 completed turns from the timeline.
  2. Pre-generate `newAgentId` and write `handoffs/<slug>.md` scoped to it.
  3. Create the new session in the bot's workspace with the failed session's live provider/model/thinking/mode. `agent.open.before` injects memory and the handoff.
  4. Append `rollover` v1 timeline cards to the new session (`direction: "continued"`) and the old one (`direction: "archived"`).
  5. Persist the old session in `rollover-state.json`, bind the new one in `bots.json`, emit `bot-changes`, hand over running workers, then archive the old session once its queue is moved.
  6. Send the unanswered prompt again, once. If that prompt overflows too, the session is left as it is.

The `rollover` card kind, its old `reason` values and the `system:rollover:` message prefix stay readable for existing timelines.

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
- Only calls `agent.reload()` when `status === "idle"`, not currently being replaced, zero pending permissions, zero queued messages, and zero active background work.
- Never interrupts `running` or `initializing` turns, and never wakes `closed` sessions (which naturally run `agent.open.before` on next open).
