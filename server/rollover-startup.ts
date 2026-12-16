import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import type { PaseoClient } from "./native-bots.ts";

const execFileAsync = promisify(execFile);

export type LocalDaemonClient = ReturnType<typeof createHostClient>;

/** Connects to the local daemon directly, for calls the scoped plugin SDK does not expose. */
export async function withLocalDaemon<T>(home: string, clientId: string, work: (client: LocalDaemonClient) => Promise<T>): Promise<T> {
  const { stdout } = await execFileAsync("paseo", ["daemon", "status", "--json", "--home", home], { timeout: 5_000 });
  const { listen } = JSON.parse(stdout) as { listen?: string };
  if (!listen) throw new Error("Local Paseo daemon has no listen address");
  const client = createHostClient(listen, {
    clientId,
    clientType: "cli",
    reconnect: { enabled: false },
    connectTimeoutMs: 5_000,
    localCredential: async () => (await readFile(join(home, "local-credential"), "utf8")).trim(),
  });
  try {
    await client.connect();
    return await work(client);
  } finally {
    await client.close();
  }
}

// Paseo 0.20 supplies the scoped SDK in hooks and RPCs, but not in the
// plugin entry point. Use the local daemon's endpoint for startup recovery.
export async function withLocalPaseo(home: string, recover: (paseo: PaseoClient) => Promise<void>) {
  await withLocalDaemon(home, "nexus-bots-rollover-recovery", async (client) => {
    const paseo = createPaseoApi(client);
    try {
      await recover(paseo);
    } finally {
      await paseo.dispose();
    }
  });
}
