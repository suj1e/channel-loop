import path from "node:path";
import { describe, expect, it } from "vitest";
import { interpolateEnv, parseConfigText } from "../../src/core/config.js";
import { baseConfigYaml, tempDir } from "../helpers.js";

describe("config", () => {
  it("interpolates env vars with defaults and errors on missing", () => {
    expect(interpolateEnv("a=${FOO} b=${BAR:-def}", { FOO: "x" } as any)).toBe("a=x b=def");
    expect(interpolateEnv("${FOO:-fallback}", {} as any)).toBe("fallback");
    expect(() => interpolateEnv("${MISSING_VAR}", {} as any)).toThrow(/MISSING_VAR/);
  });

  it("parses yaml, applies defaults and interpolates env", () => {
    const dir = tempDir();
    const yaml = baseConfigYaml(dir).replace("version: 1", "version: 1");
    const cfg = parseConfigText(yaml, path.join(dir, "config.yaml"), {});
    expect(cfg.version).toBe(1);
    expect(cfg.stateDir).toBe(dir);
    expect(cfg.channels[0].driver).toBe("browser-cdp");
    expect(cfg.channels[0].pollMs).toBe(25000);
    expect(cfg.channels[0].driverConfig.cdpPort).toBe(9333);
    expect(cfg.channels[0].screenshot.keepDays).toBe(14);
    expect(cfg.input.stripPrefixes).toEqual([]);
    expect(cfg.access.maxSendsPerMinute).toBe(12);

    const withEnv = parseConfigText(
      baseConfigYaml(dir).replace(/profileDir: .*/, `profileDir: \${PROFILE_DIR:-${dir}}`),
      path.join(dir, "config.yaml"),
      { PROFILE_DIR: "/tmp/custom-profile" },
    );
    expect(withEnv.channels[0].driverConfig.profileDir).toBe("/tmp/custom-profile");
  });

  it("rejects invalid configs with readable errors", () => {
    const dir = tempDir();
    const yaml = baseConfigYaml(dir).replace("driver: browser-cdp", "driver: bot-gateway");
    expect(() => parseConfigText(yaml, path.join(dir, "config.yaml"), {})).toThrow(/Invalid config/);
  });

  it("rejects routes referencing unknown endpoints or channels", () => {
    const dir = tempDir();
    const badEp = baseConfigYaml(dir).replace("endpoints: [file-out]", "endpoints: [nope]");
    expect(() => parseConfigText(badEp, path.join(dir, "config.yaml"), {})).toThrow(/unknown endpoint/);
    const badCh = baseConfigYaml(dir).replace("channel: feishu-main", "channel: other");
    expect(() => parseConfigText(badCh, path.join(dir, "config.yaml"), {})).toThrow(/unknown channel/);
  });

  it("resolves relative stateDir and file endpoint paths against config directory", () => {
    const dir = tempDir();
    const yaml = `version: 1
stateDir: ./state-dir
channels:
  - id: c
    platform: feishu
    driver: browser-cdp
    driverConfig:
      profileDir: ./profiles/c
      url: https://example.feishu.cn/next/messenger/
    conversations:
      - id: swarm
        match: { name: swarm }
endpoints:
  - id: f
    kind: file
    path: ./out/messages.jsonl
routes:
  - match: { conversation: swarm }
    endpoints: [f]
`;
    const cfg = parseConfigText(yaml, path.join(dir, "config.yaml"), {});
    expect(cfg.stateDir).toBe(path.join(dir, "state-dir"));
    expect(cfg.channels[0].driverConfig.profileDir).toBe(path.join(dir, "profiles/c"));
    expect(cfg.endpoints[0].path).toBe(path.join(dir, "out/messages.jsonl"));
  });
});
