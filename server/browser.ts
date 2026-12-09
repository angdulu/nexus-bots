import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { liveViewUrl } from "../shared/browser.ts";

const runScript = promisify(execFile);

export async function startBrowserLiveView(run = runScript) {
  try {
    const { stdout } = await run(join(homedir(), ".local/bin/nexus-browser-live"), ["start"], {
      encoding: "utf8",
      timeout: 20_000,
      maxBuffer: 16 * 1024,
    });
    const url = liveViewUrl.safeParse(stdout.trim());
    if (!url.success) return { error: "Browser live view returned an invalid link." };
    return { url: url.data };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { error: "Browser live view is unavailable on this host." };
    }
    console.error("Browser live view:", error);
    return { error: "Could not start browser live view." };
  }
}
