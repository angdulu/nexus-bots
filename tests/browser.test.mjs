import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { captureBrowserSnapshot, startBrowserLiveView } from "../server/browser.ts";
import { browserLiveViewRpc, browserSnapshotRpc } from "../shared/browser.ts";

const url = "http://100.127.255.2:6080/vnc.html?autoconnect=true&resize=scale";

test("browser.live-view runs the fixed launcher and returns its trimmed URL", async () => {
  assert.equal(browserLiveViewRpc.name, "browser.live-view");
  assert.equal(browserLiveViewRpc.input.safeParse({ command: "anything" }).success, false);
  const result = await startBrowserLiveView(async (command, args, options) => {
    assert.equal(command, join(homedir(), ".local/bin/nexus-browser-live"));
    assert.deepEqual(args, ["start"]);
    assert.ok(options.timeout > 0);
    return { stdout: url + "\n" };
  });
  assert.deepEqual(browserLiveViewRpc.output.parse(result), { url });
});

test("browser.live-view rejects missing and unexpected URLs", async () => {
  for (const stdout of ["", url.replace("100.127.255.2", "192.0.2.1"), url.replace("http:", "file:")]) {
    const result = await startBrowserLiveView(async () => ({ stdout }));
    assert.deepEqual(browserLiveViewRpc.output.parse(result), {
      error: "Browser live view returned an invalid link.",
    });
  }
});

test("browser.live-view reports a missing launcher", async () => {
  const result = await startBrowserLiveView(async () => {
    throw Object.assign(new Error("missing script"), { code: "ENOENT" });
  });
  assert.deepEqual(browserLiveViewRpc.output.parse(result), {
    error: "Browser live view is unavailable on this host.",
  });
});

test("browser.live-view reports launcher failures without exposing stderr", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const result = await startBrowserLiveView(async () => {
    throw Object.assign(new Error("launcher failed"), { stderr: "internal details" });
  });
  assert.deepEqual(browserLiveViewRpc.output.parse(result), {
    error: "Could not start browser live view.",
  });
  assert.equal(log.mock.callCount(), 1);
});

test("browser.snapshot returns a JPEG screenshot from CDP", async () => {
  assert.equal(browserSnapshotRpc.name, "browser.snapshot");
  assert.equal(browserSnapshotRpc.input.safeParse({ extra: 1 }).success, false);
  const listeners = new Map();
  const fakeSocket = {
    addEventListener(type, fn) { listeners.set(type, fn); },
    send(payload) {
      const req = JSON.parse(payload);
      listeners.get("message")?.({
        data: JSON.stringify({ id: req.id, result: { data: "ZmFrZS1qcGVn" } }),
      });
    },
    close() {},
  };
  const result = await captureBrowserSnapshot(
    async () => ({
      ok: true,
      async json() {
        return [{
          type: "page",
          title: "Example",
          url: "https://example.com",
          webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/1",
        }];
      },
    }),
    () => {
      queueMicrotask(() => listeners.get("open")?.());
      return fakeSocket;
    },
  );
  assert.deepEqual(browserSnapshotRpc.output.parse(result), {
    data: "ZmFrZS1qcGVn",
    mimeType: "image/jpeg",
    title: "Example",
    url: "https://example.com",
  });
});

test("browser.snapshot reports unavailable when CDP fails", async () => {
  const result = await captureBrowserSnapshot(async () => {
    throw new Error("ECONNREFUSED");
  });
  assert.deepEqual(browserSnapshotRpc.output.parse(result), {
    error: "Browser snapshot is unavailable.",
  });
});
