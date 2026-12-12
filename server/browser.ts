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

export async function captureBrowserSnapshot(
  fetchJson: typeof fetch = fetch,
  createSocket: (url: string) => WebSocket = (url) => new WebSocket(url),
): Promise<{ data: string; mimeType: "image/jpeg"; title?: string; url?: string } | { error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2_000);
  try {
    const res = await fetchJson("http://127.0.0.1:9222/json/list", {
      signal: controller.signal,
    });
    if (!res.ok) return { error: "Browser snapshot is unavailable." };
    const targets = (await res.json()) as Array<{
      type?: string;
      title?: string;
      url?: string;
      webSocketDebuggerUrl?: string;
    }>;
    const target = targets.find(
      (t) => t.type === "page" && typeof t.webSocketDebuggerUrl === "string"
        && t.webSocketDebuggerUrl.startsWith("ws://127.0.0.1:9222/"),
    );
    if (!target?.webSocketDebuggerUrl) {
      return { error: "No active browser page." };
    }
    const base64 = await new Promise<string>((resolve, reject) => {
      const ws = createSocket(target.webSocketDebuggerUrl!);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error("timeout"));
      }, 3_000);
      const finish = (fn: () => void) => {
        clearTimeout(timer);
        try { ws.close(); } catch {}
        fn();
      };
      ws.addEventListener("open", () => {
        const send = ws.send.bind(ws);
        send(JSON.stringify({
          id: 1,
          method: "Page.captureScreenshot",
          params: { format: "jpeg", quality: 75 },
        }));
      });
      ws.addEventListener("message", (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as {
            id?: number;
            result?: { data?: string };
            error?: { message?: string };
          };
          if (msg.id !== 1) return;
          if (typeof msg.result?.data === "string" && msg.result.data.length > 0) {
            finish(() => resolve(msg.result!.data!));
          } else {
            finish(() => reject(new Error(msg.error?.message ?? "empty screenshot")));
          }
        } catch (err) {
          finish(() => reject(err));
        }
      });
      ws.addEventListener("error", () => finish(() => reject(new Error("ws error"))));
    });
    return {
      data: base64,
      mimeType: "image/jpeg",
      ...(target.title ? { title: target.title } : {}),
      ...(target.url ? { url: target.url } : {}),
    };
  } catch {
    return { error: "Browser snapshot is unavailable." };
  } finally {
    clearTimeout(timer);
  }
}
