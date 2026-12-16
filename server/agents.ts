import { createHash } from "node:crypto";
import type { PaseoClient } from "./native-bots.ts";

type AgentListPage = Awaited<ReturnType<PaseoClient["agents"]["list"]>>;
export type ListedAgent = AgentListPage["entries"][number]["agent"];

/** UUID derived from its inputs, so a retry always targets the same agent or message. */
export function stableUuid(namespace: string, ...parts: readonly string[]): string {
  const bytes = createHash("sha256").update(JSON.stringify([namespace, ...parts])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function readParentAgentId(
  agent: { parentAgentId?: string | null; labels?: Record<string, unknown> } | null | undefined,
): string | null {
  if (!agent) return null;
  if (typeof agent.parentAgentId === "string" && agent.parentAgentId.trim()) return agent.parentAgentId.trim();
  const label = agent.labels?.["paseo.parent-agent-id"];
  return typeof label === "string" && label.trim() ? label.trim() : null;
}

/** Walks every agent, background ones included, and fetches a page only when it is reached. */
export async function* eachAgent(
  paseo: PaseoClient,
  options: { includeArchived?: boolean } = {},
): AsyncGenerator<ListedAgent> {
  let cursor: string | undefined;
  do {
    const page = await paseo.agents.list({
      includeBackground: true,
      ...(options.includeArchived ? { includeArchived: true } : {}),
      page: { limit: 100, cursor },
    });
    for (const { agent } of page.entries) yield agent;
    cursor = page.pageInfo?.nextCursor ?? undefined;
  } while (cursor);
}
