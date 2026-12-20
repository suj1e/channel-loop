import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildEndpoints } from "../../src/core/endpoints.js";
import { HealthRegistry } from "../../src/core/health.js";
import { createNullLogger } from "../../src/core/logger.js";
import { LoopRunner } from "../../src/core/loop-runner.js";
import { FakeAdapter, FakeNotifier, makeConfig, makeEnv, makeStore, tempDir } from "../helpers.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function setup(adapter = new FakeAdapter(), extraYaml = "") {
  const stateDir = tempDir();
  dirs.push(stateDir);
  const config = makeConfig(stateDir, extraYaml);
  const channel = config.channels[0];
  const { store, state } = makeStore(stateDir);
  const endpoints = buildEndpoints(config.endpoints);
  const notifier = new FakeNotifier();
  const health = new HealthRegistry(path.join(stateDir, "runtime"), createNullLogger());
  const runner = new LoopRunner({
    adapter,
    channel,
    config,
    state,
    stateStore: store,
    routes: config.routes,
    endpoints,
    notifier: notifier as any,
    logger: createNullLogger(),
    health,
    adapterContext: {
      stateDir,
      mediaDir: path.join(stateDir, "media", "feishu-main"),
      logsDir: path.join(stateDir, "logs"),
      logger: createNullLogger(),
      signal: new AbortController().signal,
    },
  });
  const outFile = path.join(stateDir, "received.jsonl");
  const lines = () =>
    fs.existsSync(outFile)
      ? fs
          .readFileSync(outFile, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
  return { adapter, config, stateDir, store, state, runner, notifier, lines, outFile };
}

describe("LoopRunner", () => {
  it("baselines first snapshot without dispatching history, then dispatches new non-self messages once", async () => {
    const t = setup();
    t.adapter.messages = [makeEnv("m1"), makeEnv("m2", { isSelf: true })];
    await t.runner.tickOnce();
    expect(t.lines()).toHaveLength(0);
    expect(t.state.cursors.swarm.baselineDone).toBe(true);
    expect(t.state.cursors.swarm.seenIds).toEqual(["m1", "m2"]);

    t.adapter.messages = [makeEnv("m1"), makeEnv("m2", { isSelf: true }), makeEnv("m3", { text: "hello from group" })];
    await t.runner.tickOnce();
    const got = t.lines();
    expect(got).toHaveLength(1);
    expect(got[0].msgId).toBe("m3");
    expect(got[0].text).toBe("hello from group");

    // Running again with the same DOM must not redispatch (dedupe by data-id)
    await t.runner.tickOnce();
    expect(t.lines()).toHaveLength(1);

    // Self messages are recorded silently, never routed
    t.adapter.messages = [...t.adapter.messages, makeEnv("m4", { isSelf: true, text: "my own reply" })];
    await t.runner.tickOnce();
    expect(t.lines()).toHaveLength(1);
    expect(t.state.cursors.swarm.seenIds).toContain("m4");
  });

  it("resumes after restart without losing or duplicating messages", async () => {
    const t = setup();
    t.adapter.messages = [makeEnv("m1")];
    await t.runner.tickOnce();
    t.adapter.messages.push(makeEnv("m2"));
    await t.runner.tickOnce();
    expect(t.lines().map((l) => l.msgId)).toEqual(["m2"]);

    // Simulate restart: new runner reads state from disk
    const { store, state } = makeStore(t.stateDir);
    const runner2 = new LoopRunner({
      adapter: t.adapter,
      channel: t.config.channels[0],
      config: t.config,
      state,
      stateStore: store,
      routes: t.config.routes,
      endpoints: buildEndpoints(t.config.endpoints),
      notifier: t.notifier as any,
      logger: createNullLogger(),
      health: new HealthRegistry(path.join(t.stateDir, "runtime"), createNullLogger()),
      adapterContext: {
        stateDir: t.stateDir,
        mediaDir: path.join(t.stateDir, "media", "feishu-main"),
        logsDir: path.join(t.stateDir, "logs"),
        logger: createNullLogger(),
        signal: new AbortController().signal,
      },
    });
    await runner2.tickOnce();
    expect(t.lines().map((l) => l.msgId)).toEqual(["m2"]);

    t.adapter.messages.push(makeEnv("m3"));
    await runner2.tickOnce();
    expect(t.lines().map((l) => l.msgId)).toEqual(["m2", "m3"]);
  });

  it("alerts once on login_lost and sends recovered after ok", async () => {
    const t = setup();
    t.adapter.messages = [makeEnv("m1")];
    t.adapter.inspectStatus = "login_lost";
    t.adapter.inspectDetail = "login page";
    await t.runner.tickOnce();
    await t.runner.tickOnce();
    expect(t.notifier.events.filter((e) => e.event === "login_lost")).toHaveLength(1);
    expect(t.state.alerts.login_lost.active).toBe(true);
    expect(t.lines()).toHaveLength(0);

    t.adapter.inspectStatus = "ok";
    await t.runner.tickOnce();
    expect(t.state.alerts.login_lost.active).toBe(false);
    expect(t.notifier.events.filter((e) => e.event === "recovered")).toHaveLength(1);
  });

  it("reports page_changed from poll health and does not baseline while unhealthy", async () => {
    const t = setup();
    t.adapter.pollHealth = "page_changed";
    await t.runner.tickOnce();
    await t.runner.tickOnce();
    expect(t.notifier.events.filter((e) => e.event === "page_changed")).toHaveLength(1);
    expect(t.state.cursors.swarm.baselineDone).toBeFalsy();
  });

  it("fans out text routes to multiple endpoints and only leader for non-text", async () => {
    const stateDir = tempDir();
    dirs.push(stateDir);
    const extra = `
  - id: file-text
    kind: file
    path: ${stateDir}/text-only.jsonl
`;
    const configYaml = `version: 1
stateDir: ${stateDir}
logLevel: error
channels:
  - id: feishu-main
    platform: feishu
    driver: browser-cdp
    pollMs: 25000
    driverConfig:
      cdpPort: 9333
      profileDir: ${stateDir}/profiles/p
      url: https://example.feishu.cn/next/messenger/
    conversations:
      - id: swarm
        match: { name: swarm, type: group }
endpoints:
  - id: file-out
    kind: file
    path: ${stateDir}/all.jsonl
${extra}
routes:
  - match: { channel: feishu-main, conversation: swarm, types: [text] }
    endpoints: [file-out, file-text]
  - match: { channel: feishu-main, conversation: swarm }
    endpoints: [file-out]
`;
    fs.writeFileSync(path.join(stateDir, "config.yaml"), configYaml);
    const config = (await import("../../src/core/config.js")).parseConfigText(
      configYaml,
      path.join(stateDir, "config.yaml"),
      {},
    );
    const adapter = new FakeAdapter();
    const { store, state } = makeStore(stateDir);
    const runner = new LoopRunner({
      adapter,
      channel: config.channels[0],
      config,
      state,
      stateStore: store,
      routes: config.routes,
      endpoints: buildEndpoints(config.endpoints),
      notifier: new FakeNotifier() as any,
      logger: createNullLogger(),
      health: new HealthRegistry(path.join(stateDir, "runtime"), createNullLogger()),
      adapterContext: {
        stateDir,
        mediaDir: path.join(stateDir, "media"),
        logsDir: path.join(stateDir, "logs"),
        logger: createNullLogger(),
        signal: new AbortController().signal,
      },
    });
    adapter.messages = [makeEnv("m1")];
    await runner.tickOnce();
    adapter.messages.push(makeEnv("m2", { type: "text" }), makeEnv("m3", { type: "card", text: "meeting card" }));
    await runner.tickOnce();
    const all = fs
      .readFileSync(path.join(stateDir, "all.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const textOnly = fs
      .readFileSync(path.join(stateDir, "text-only.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(all.map((x) => x.msgId)).toEqual(["m2", "m3"]);
    expect(textOnly.map((x) => x.msgId)).toEqual(["m2"]);
  });
});
