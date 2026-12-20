import { describe, expect, it } from "vitest";
import type { ChannelAdapter } from "../../src/core/types.js";
import { FakeAdapter } from "../helpers.js";

/** Generic adapter contract checks shared by fake/feishu/discord adapters. */
export function runAdapterContractTests(
  name: string,
  createAdapter: () => ChannelAdapter,
  opts: { browser?: boolean } = {},
) {
  describe(`adapter contract: ${name}`, () => {
    it("declares browser-cdp driver and honest capabilities", () => {
      const a = createAdapter();
      expect(a.driver).toBe("browser-cdp");
      expect(typeof a.capabilities.textIn).toBe("boolean");
      expect(a.capabilities.textOut).toBe(true);
      if (opts.browser) {
        // Browser-driven adapters always support readback confirmation and carry an id
        expect(a.capabilities.readReceipt).toBe(true);
      }
    });

    it("returns a structured SendResult from send()", async () => {
      const a = createAdapter();
      try {
        await a.init({
          stateDir: "/tmp/channel-loop-contract",
          mediaDir: "/tmp/channel-loop-contract/media",
          logsDir: "/tmp/channel-loop-contract/logs",
          logger: { debug() {}, info() {}, warn() {}, error() {} },
          signal: new AbortController().signal,
        });
        const res = await a.send({ channel: a.id, conversation: "nope", text: "" });
        expect(typeof res.ok).toBe("boolean");
        expect(res.channel).toBe(a.id);
      } finally {
        await a.close().catch(() => {});
      }
    });
  });
}

runAdapterContractTests("FakeAdapter", () => new FakeAdapter());
