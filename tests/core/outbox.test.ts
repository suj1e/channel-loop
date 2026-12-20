import { describe, expect, it } from "vitest";
import { ChannelError } from "../../src/core/errors.js";
import { createNullLogger } from "../../src/core/logger.js";
import { markSending, prepareOutbox, stuckRecords } from "../../src/core/outbox.js";
import { recoverStuckOutbox, sendWithOutbox } from "../../src/core/send.js";
import { FakeAdapter, makeConfig, makeStore, tempDir } from "../helpers.js";

function deps(overrides: { adapter?: FakeAdapter; dedupeWindowMs?: number } = {}) {
  const stateDir = tempDir();
  const config = makeConfig(stateDir);
  if (overrides.dedupeWindowMs !== undefined) config.dedupeWindowMs = overrides.dedupeWindowMs;
  const adapter = overrides.adapter ?? new FakeAdapter();
  const { store, state } = makeStore(stateDir);
  return {
    stateDir,
    config,
    adapter,
    store,
    stateStore: store,
    state,
    logger: createNullLogger(),
    channelConfig: config.channels[0],
    sleepFn: async () => {},
  };
}

describe("sendWithOutbox", () => {
  it("sends once and records sent state", async () => {
    const d = deps();
    const res = await sendWithOutbox(d, { channel: "feishu-main", conversation: "swarm", text: "hello" });
    expect(res.ok).toBe(true);
    expect(res.msgId).toBe("sent-1");
    expect(d.adapter.sendCalls).toHaveLength(1);
    expect(d.state.outbox).toHaveLength(1);
    expect(d.state.outbox[0].state).toBe("sent");
    expect(d.state.outbox[0].msgId).toBe("sent-1");
    expect(d.state.stats.sendsOk).toBe(1);
  });

  it("dedupes by explicit idempotency key even for different text", async () => {
    const d = deps();
    const r1 = await sendWithOutbox(d, {
      channel: "feishu-main",
      conversation: "swarm",
      text: "first",
      idempotencyKey: "reply:msg-1",
    });
    const r2 = await sendWithOutbox(d, {
      channel: "feishu-main",
      conversation: "swarm",
      text: "second different text",
      idempotencyKey: "reply:msg-1",
    });
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r2.deduped).toBe(true);
    expect(r2.msgId).toBe(r1.msgId);
    expect(d.adapter.sendCalls).toHaveLength(1);
  });

  it("dedupes same content within window, allows after window", async () => {
    const d = deps({ dedupeWindowMs: 15000 });
    const r1 = await sendWithOutbox(d, { channel: "feishu-main", conversation: "swarm", text: "same text" });
    const r2 = await sendWithOutbox(d, { channel: "feishu-main", conversation: "swarm", text: "same   text  " });
    expect(r2.deduped).toBe(true);
    expect(d.adapter.sendCalls).toHaveLength(1);
    expect(r1.msgId).toBe(r2.msgId);

    // after window (force record timestamp into the past)
    d.state.outbox[0].updatedAt = new Date(Date.now() - 60_000).toISOString();
    const r3 = await sendWithOutbox(d, { channel: "feishu-main", conversation: "swarm", text: "same text" });
    expect(r3.deduped).toBeUndefined();
    expect(d.adapter.sendCalls).toHaveLength(2);
  });

  it("retries retryable failures then succeeds", async () => {
    const d = deps();
    d.adapter.sendResults = [
      new ChannelError("cdp_timeout", "timeout", { retryable: true }),
      new ChannelError("cdp_timeout", "timeout again", { retryable: true }),
      { ok: true, channel: "feishu-main", conversation: "swarm", msgId: "sent-3", attempts: 1 },
    ];
    const res = await sendWithOutbox(d, { channel: "feishu-main", conversation: "swarm", text: "retry me" });
    expect(res.ok).toBe(true);
    expect(res.attempts).toBe(3);
    expect(d.adapter.sendCalls).toHaveLength(3);
    expect(d.state.outbox[0].state).toBe("sent");
    expect(d.state.outbox[0].attempts).toBe(3);
  });

  it("does not retry non-retryable failures and reports structured error", async () => {
    const d = deps();
    d.adapter.sendResults = [new ChannelError("login_lost", "login lost", { retryable: false })];
    const res = await sendWithOutbox(d, { channel: "feishu-main", conversation: "swarm", text: "nope" });
    expect(res.ok).toBe(false);
    expect(res.attempts).toBe(1);
    expect(res.error).toEqual({ code: "login_lost", message: "login lost", retryable: false });
    expect(d.state.outbox[0].state).toBe("failed");
    expect(d.state.stats.sendsFailed).toBe(1);
  });

  it("dry-run does not send or mutate outbox", async () => {
    const d = deps();
    const res = await sendWithOutbox(d, {
      channel: "feishu-main",
      conversation: "swarm",
      text: "hello",
      dryRun: true,
    });
    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(d.adapter.sendCalls).toHaveLength(0);
    expect(d.state.outbox).toHaveLength(0);
  });

  it("rejects empty message", async () => {
    const d = deps();
    const res = await sendWithOutbox(d, { channel: "feishu-main", conversation: "swarm" });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("invalid_input");
    expect(d.adapter.sendCalls).toHaveLength(0);
  });

  it("recovers stuck sending records via readback", async () => {
    const d = deps();
    d.adapter.findSelfResult = { msgId: "recovered-1" };
    const prep = prepareOutbox(
      d.state,
      { channel: "feishu-main", conversation: "swarm", text: "maybe sent" },
      { dedupeWindowMs: 15000 },
    );
    const rec = prep.record!;
    markSending(rec);
    rec.updatedAt = new Date(Date.now() - 120_000).toISOString();
    const stuck = stuckRecords(d.state);
    expect(stuck).toHaveLength(1);
    const n = await recoverStuckOutbox(d);
    expect(n).toBe(1);
    expect(rec.state).toBe("sent");
    expect(rec.msgId).toBe("recovered-1");
  });

  it("marks stuck sending records failed when readback finds nothing", async () => {
    const d = deps();
    d.adapter.findSelfResult = null;
    const prep = prepareOutbox(
      d.state,
      { channel: "feishu-main", conversation: "swarm", text: "lost" },
      { dedupeWindowMs: 15000 },
    );
    const rec = prep.record!;
    markSending(rec);
    rec.updatedAt = new Date(Date.now() - 120_000).toISOString();
    await recoverStuckOutbox(d);
    expect(rec.state).toBe("failed");
    expect(rec.lastError).toContain("interrupted");
  });

  it("rate limit blocks excessive sends per conversation", async () => {
    const stateDir = tempDir();
    const extra = "access:\n  maxSendsPerMinute: 1\n";
    const config = makeConfig(stateDir, extra);
    const { store, state } = makeStore(stateDir);
    const adapter = new FakeAdapter();
    const d = {
      adapter,
      stateStore: store,
      state,
      config,
      channelConfig: config.channels[0],
      logger: createNullLogger(),
      sleepFn: async () => {},
    };
    const r1 = await sendWithOutbox(d, { channel: "feishu-main", conversation: "swarm", text: "one" });
    expect(r1.ok).toBe(true);
    const r2 = await sendWithOutbox(d, { channel: "feishu-main", conversation: "swarm", text: "two" });
    expect(r2.ok).toBe(false);
    expect(r2.error?.code).toBe("rate_limited");
  });
});
