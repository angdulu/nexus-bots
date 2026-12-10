import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import type { PaseoClient } from "./native-bots.ts";

const execFileAsync = promisify(execFile);

// Paseo 0.20 supplies the scoped SDK in hooks and RPCs, but not in the
// plugin entry point. Use the local daemon's endpoint for startup recovery.
export async function withLocalPaseo(home: string, recover: (paseo: PaseoClient) => Promise<void>) {
  const { stdout } = await execFileAsync("paseo", ["daemon", "status", "--json", "--home", home], { timeout: 5_000 });
  const { listen } = JSON.parse(stdout) as { listen?: string };
  if (!listen) throw new Error("Local Paseo daemon has no listen address");
  const client = createHostClient(listen, {
    clientId: "nexus-bots-rollover-recovery",
    clientType: "cli",
    reconnect: { enabled: false },
    connectTimeoutMs: 5_000,
    localCredential: async () => (await readFile(join(home, "local-credential"), "utf8")).trim(),
  });
  const paseo = createPaseoApi(client);
  try {
    await client.connect();
    await recover(paseo);
  } finally {
    try { await paseo.dispose(); } finally { await client.close(); }
  }
}

