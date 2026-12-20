import { describe, expect, it } from "vitest";
import { acceptEnvelope } from "../../src/core/ingress.js";
import { createNullLogger } from "../../src/core/logger.js";
import type { AgentEndpoint, Envelope } from "../../src/core/types.js";
import { FakeAdapter, makeConfig, makeEnv, makeStore, tempDir } from "../helpers.js";

function setup(extraYaml = "") {
  const stateDir = tempDir();
  const config = makeConfig(stateDir, extraYaml);
  const { store, state } = makeStore(stateDir);
  const delivered: Array<{ ep: string; msgId: string }> = [];
  const makeEp = (id: string): AgentEndpoint => ({
    id,
    kind: "fake",
    async deliver(env: Envelope) {
      delivered.push({ ep: id, msgId: env.msgId });
      return { ok: true };
    },
  });
  const endpoints = new Map<string, AgentEndpoint>([
    ["file-out", makeEp("file-out")],
    ["second", makeEp("second")],
  ]);
  const deps = {
    state,
    stateStore: store,
    routes: config.routes,
    endpoints,
    logger: createNullLogger(),
    seenMax: config.seenMax,
    config,
  };
  return { stateDir, config, store, state, deps, delivered };
}

describe("acceptEnvelope", () => {
  it("records seen, dispatches non-self, and dedupes repeated msgId", async () => {
    const t = setup();
    const env = makeEnv("m1");
    const r1 = await acceptEnvelope(env, t.deps);
    expect(r1.dispatched).toBe(true);
    expect(r1.delivered).toBe(1);
    expect(t.state.cursors.swarm.seenIds).toContain("m1");
    expect(t.state.stats.messagesIn).toBe(1);

    const r2 = await acceptEnvelope(makeEnv("m1"), t.deps);
    expect(r2.reason).toBe("duplicate");
    expect(t.delivered).toHaveLength(1);
  });

  it("never routes self messages", async () => {
    const t = setup();
    const r = await acceptEnvelope(makeEnv("self1", { isSelf: true }), t.deps);
    expect(r.reason).toBe("self");
    expect(t.delivered).toHaveLength(0);
    expect(t.state.cursors.swarm.seenIds).toContain("self1");
  });

  it("applies sender allowlist, conversation allowlist and mention requirement", async () => {
    const t = setup(`access:
  allowedSenders: [Alice]
  allowedConversations: [swarm]
  requireMention: true
`);
    const fromBob = makeEnv("m1");
    expect((await acceptEnvelope(fromBob, t.deps)).reason).toBe("sender-filtered");

    const fromAlice = makeEnv("m2");
    fromAlice.sender.name = "Alice";
    expect((await acceptEnvelope(fromAlice, t.deps)).reason).toBe("no-mention");
    fromAlice.addressed = true;
    fromAlice.msgId = "m3";
    fromAlice.key = "feishu-main:m3";
    expect((await acceptEnvelope(fromAlice, t.deps)).dispatched).toBe(true);
  });

  it("trims seen list to seenMax", async () => {
    const t = setup();
    t.deps.seenMax = 3;
    for (let i = 0; i < 5; i++) {
      await acceptEnvelope(makeEnv(`m${i}`), t.deps);
    }
    expect(t.state.cursors.swarm.seenIds).toEqual(["m2", "m3", "m4"]);
  });

  it("dispatches to all fan-out endpoints in one rule", async () => {
    const stateDir = tempDir();
    const config = makeConfig(stateDir).channels[0];
    void config;
    const t = setup();
    t.deps.routes = [{ match: { channel: "feishu-main", conversation: "swarm" }, endpoints: ["file-out", "second"] }];
    const r = await acceptEnvelope(makeEnv("m1"), t.deps);
    expect(r.delivered).toBe(2);
    expect(t.delivered.map((d) => d.ep)).toEqual(["file-out", "second"]);
  });
});
