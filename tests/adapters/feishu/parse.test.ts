import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type RawFeishuMessage,
  buildExtractScript,
  mapFeishuType,
  normalizeRawMessages,
} from "../../../src/adapters/feishu-cdp/parse.js";
import { FEISHU_DEFAULT_SELECTORS, mergeSelectors } from "../../../src/adapters/feishu-cdp/selectors.js";

const fixturesDir = path.join(process.cwd(), "tests/fixtures/feishu-dom");
const conv = { id: "swarm", match: { name: "swarm", type: "group" as const } };
const load = (name: string) => JSON.parse(fs.readFileSync(path.join(fixturesDir, name), "utf8")) as RawFeishuMessage[];

describe("feishu DOM parse/normalize", () => {
  it("normalizes text + self messages into envelopes with stable keys", () => {
    const envs = normalizeRawMessages(load("text.json"), conv, {
      channel: "feishu-main",
      now: "2026-12-20T10:00:00.000Z",
      senderNameFallback: true,
    });
    expect(envs).toHaveLength(2);
    expect(envs[0]).toMatchObject({
      key: "feishu-main:7720581045833173953",
      channel: "feishu-main",
      platform: "feishu",
      driver: "browser-cdp",
      msgId: "7720581045833173953",
      text: "现在汇报一下呢",
      type: "text",
      ts: "5:55 PM",
      sender: { name: "苏杰", isSelf: false, kind: "human" },
      conversation: { id: "swarm", name: "swarm", type: "group" },
    });
    expect(envs[1].sender.isSelf).toBe(true);
    expect(envs[1].sender.kind).toBe("agent");
  });

  it("falls back sender names for consecutive grouped messages", () => {
    const envs = normalizeRawMessages(load("consecutive.json"), conv, { channel: "feishu-main", now: "now" });
    expect(envs.map((e) => e.sender.name)).toEqual(["苏杰", "苏杰", "miko", "miko", "苏杰"]);
    expect(envs.map((e) => e.sender.isSelf)).toEqual([false, false, true, true, false]);
  });

  it("maps message types, drops duplicate ids and keeps empty content for image/file", () => {
    const envs = normalizeRawMessages(load("mixed.json"), conv, { channel: "feishu-main", now: "now" });
    expect(envs.map((e) => e.msgId)).toEqual(["a1", "a2", "a3", "a4"]);
    expect(envs.map((e) => e.type)).toEqual(["text", "card", "image", "file"]);
    expect(envs[2].text).toBe("");
    expect(mapFeishuType("unknown-message")).toBe("unknown");
  });

  it("disables sender fallback when configured", () => {
    const envs = normalizeRawMessages(load("consecutive.json"), conv, {
      channel: "feishu-main",
      now: "now",
      senderNameFallback: false,
    });
    expect(envs[1].sender.name).toBe("未知");
    expect(envs[3].sender.name).toBe("未知");
  });

  it("buildExtractScript embeds selectors and is syntactically valid", () => {
    const script = buildExtractScript(mergeSelectors({ chatName: ".custom-chat" }));
    expect(script).toContain(".messageItem-wrapper[data-id]");
    expect(script).toContain("return JSON.stringify(out)");
    expect(() => new Function("document", `return ${script};`)).not.toThrow();
    expect(FEISHU_DEFAULT_SELECTORS.editor).toContain("contenteditable");
  });
});
