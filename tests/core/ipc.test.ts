import { describe, expect, it } from "vitest";
import { type DaemonInfo, IpcServer, ipcRequest } from "../../src/core/ipc.js";

describe("IPC", () => {
  it("authenticates and serves send/status/channels", async () => {
    const server = new IpcServer(
      {
        send: async (body) => ({ ok: true, echo: body }),
        status: async () => ({ running: true }),
        channels: async () => [{ id: "feishu-main" }],
      },
      "test-token",
    );
    const port = await server.listen();
    const info: DaemonInfo = {
      pid: process.pid,
      port,
      token: "test-token",
      startedAt: "now",
      channels: ["feishu-main"],
    };
    const status = await ipcRequest(info, "GET", "/status");
    expect(status.ok).toBe(true);
    expect(status.data.running).toBe(true);

    const sent = await ipcRequest(info, "POST", "/send", { conversation: "swarm", text: "hi" });
    expect(sent).toEqual({ ok: true, echo: { conversation: "swarm", text: "hi" } });

    const bad = await ipcRequest({ ...info, token: "wrong" }, "GET", "/status");
    expect(bad.ok).toBe(false);
    expect(bad.error.code).toBe("unauthorized");
    await server.close();
  });
});
