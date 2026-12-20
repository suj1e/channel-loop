import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CommandEndpoint,
  FileEndpoint,
  HcEndpoint,
  buildEndpoints,
  formatEnvelopeText,
  renderTemplate,
} from "../../src/core/endpoints.js";
import { makeEnv, tempDir } from "../helpers.js";

describe("endpoints", () => {
  const env = makeEnv("m1", { text: "line1\nline2 中文" });

  it("renders template variables", () => {
    expect(renderTemplate("{conversationName}|{sender}|{text}|{msgId}|{ts}", env)).toBe(
      "swarm|苏杰|line1\nline2 中文|m1|6:46 PM",
    );
  });

  it("formats with original feishu-like template, oneLine and truncation", () => {
    const ep = {
      id: "hc",
      kind: "hc" as const,
      hcBin: "hc",
      target: "t2n",
      maxChars: 6000,
      oneLine: true,
      args: [],
      format:
        "【{conversationName}群消息】群：{conversationName} | 发送人：{sender} | 时间：{ts} | 原文：{text} | msg_id={msgId}",
    };
    const text = formatEnvelopeText(ep, env);
    expect(text).toContain("【swarm群消息】");
    expect(text).toContain("line1 ⏎ line2 中文");
    expect(text).toContain("msg_id=m1");

    const short = formatEnvelopeText({ ...ep, maxChars: 40 }, env);
    expect(short.length).toBeLessThanOrEqual(40);
    expect(short).toContain("已截断");
  });

  it("file endpoint appends JSONL", async () => {
    const dir = tempDir();
    const file = path.join(dir, "nested", "out.jsonl");
    const ep = new FileEndpoint({
      id: "f",
      kind: "file",
      hcBin: "hc",
      maxChars: 100,
      oneLine: false,
      args: [],
      path: file,
    });
    const r = await ep.deliver(env);
    expect(r.ok).toBe(true);
    await ep.deliver(makeEnv("m2"));
    const lines = fs
      .readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines.map((l) => l.msgId)).toEqual(["m1", "m2"]);
  });

  it("command endpoint receives envelope via env and stdin", async () => {
    const dir = tempDir();
    const out = path.join(dir, "cmd-out.json");
    const script = `const fs=require('fs');let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(
      out,
    )}, JSON.stringify({env: process.env.CHANNEL_LOOP_ENVELOPE, stdin: s}));});`;
    const ep = new CommandEndpoint({
      id: "cmd",
      kind: "command",
      hcBin: "hc",
      maxChars: 100,
      oneLine: false,
      command: process.execPath,
      args: ["-e", script],
    });
    const r = await ep.deliver(env);
    expect(r.ok).toBe(true);
    const data = JSON.parse(fs.readFileSync(out, "utf8"));
    expect(JSON.parse(data.env).msgId).toBe("m1");
    expect(JSON.parse(data.stdin).msgId).toBe("m1");
  });

  it("hc endpoint reports structured failure when binary missing", async () => {
    const ep = new HcEndpoint({
      id: "hc",
      kind: "hc",
      hcBin: "/nonexistent/hc-binary-xyz",
      target: "t2n",
      maxChars: 100,
      oneLine: false,
      args: [],
    });
    const r = await ep.deliver(env);
    expect(r.ok).toBe(false);
    expect(r.detail).toBeTruthy();
  });

  it("buildEndpoints builds all configured types", () => {
    const map = buildEndpoints([
      { id: "a", kind: "file", hcBin: "hc", maxChars: 10, oneLine: false, args: [], path: "/tmp/x" },
      { id: "b", kind: "command", hcBin: "hc", maxChars: 10, oneLine: false, args: [], command: "echo" },
      { id: "c", kind: "webhook", hcBin: "hc", maxChars: 10, oneLine: false, args: [], url: "http://x" },
    ]);
    expect(map.get("a")?.kind).toBe("file");
    expect(map.get("b")?.kind).toBe("command");
    expect(map.get("c")?.kind).toBe("webhook");
  });
});
