import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseConfigText } from "../src/core/config.js";
import { createNullLogger } from "../src/core/logger.js";
import { StateStore, freshState } from "../src/core/state-store.js";
import type {
  AdapterContext,
  AdapterState,
  AppConfig,
  Capabilities,
  ChannelAdapter,
  Cursor,
  Envelope,
  HealthReport,
  OutboundMessage,
  PollConversationConfig,
  PollResult,
  SendResult,
} from "../src/core/types.js";

export function tempDir(prefix = "channel-loop-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function baseConfigYaml(stateDir: string, extra = ""): string {
  return `version: 1
stateDir: ${stateDir}
logLevel: error
dedupeWindowMs: 15000
seenMax: 100
channels:
  - id: feishu-main
    platform: feishu
    driver: browser-cdp
    pollMs: 25000
    driverConfig:
      cdpPort: 9333
      profileDir: ${path.join(stateDir, "profiles/feishu-main/chrome-profile")}
      url: https://example.feishu.cn/next/messenger/
    conversations:
      - id: swarm
        match: { name: swarm, type: group }
endpoints:
  - id: file-out
    kind: file
    path: ${path.join(stateDir, "received.jsonl")}
routes:
  - match: { channel: feishu-main, conversation: swarm }
    endpoints: [file-out]
notifiers: []
${extra}
`;
}

export function makeConfig(stateDir: string, extra = ""): AppConfig {
  const configPath = path.join(stateDir, "config.yaml");
  return parseConfigText(baseConfigYaml(stateDir, extra), configPath, {});
}

export function makeEnv(id: string, opts: Partial<Envelope> & { isSelf?: boolean; text?: string } = {}): Envelope {
  const { isSelf, ...rest } = opts;
  const base: Envelope = {
    key: `feishu-main:${id}`,
    channel: "feishu-main",
    platform: "feishu",
    driver: "browser-cdp",
    conversation: { id: "swarm", name: "swarm", type: "group" },
    sender: { name: isSelf ? "me" : "苏杰", isSelf: !!isSelf, kind: isSelf ? "agent" : "human" },
    msgId: id,
    text: opts.text ?? `message ${id}`,
    media: [],
    type: "text",
    ts: "6:46 PM",
    receivedAt: new Date().toISOString(),
  };
  return { ...base, ...rest };
}

export class FakeAdapter implements ChannelAdapter {
  readonly id = "feishu-main";
  readonly platform = "feishu";
  readonly driver = "browser-cdp" as const;
  readonly capabilities: Capabilities = {
    textIn: true,
    textOut: true,
    mediaIn: false,
    mediaOut: true,
    edit: false,
    delete: false,
    threads: false,
    reactions: false,
    readReceipt: true,
    multiConversation: true,
  };
  inspectStatus: HealthReport["status"] = "ok";
  inspectDetail?: string;
  messages: Envelope[] = [];
  pollHealth: HealthReport["status"] = "ok";
  pollCalls = 0;
  sendCalls: OutboundMessage[] = [];
  sendResults: Array<SendResult | Error> = [];
  findSelfResult: { msgId: string; ts?: string } | null = null;
  closed = false;

  async init(_ctx: AdapterContext): Promise<void> {}
  async inspect(): Promise<HealthReport> {
    return {
      status: this.inspectStatus,
      detail: this.inspectDetail,
      at: new Date().toISOString(),
    };
  }
  async poll(_conv: PollConversationConfig, _cursor: Cursor): Promise<PollResult> {
    this.pollCalls += 1;
    return {
      messages: this.messages,
      health: { status: this.pollHealth, at: new Date().toISOString() },
    };
  }
  async send(msg: OutboundMessage): Promise<SendResult> {
    this.sendCalls.push(msg);
    const next = this.sendResults.shift();
    if (next instanceof Error) throw next;
    if (next) return next;
    return {
      ok: true,
      channel: msg.channel,
      conversation: msg.conversation,
      msgId: `sent-${this.sendCalls.length}`,
      ts: "now",
      attempts: 1,
    };
  }
  async findSelfMessage(_conversation: string, _text: string): Promise<{ msgId: string; ts?: string } | null> {
    return this.findSelfResult;
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

export function makeStore(stateDir: string, channel = "feishu-main"): { store: StateStore; state: AdapterState } {
  const store = new StateStore(stateDir, channel, "feishu");
  return { store, state: store.load() };
}

export function freshTestState(channel = "feishu-main"): AdapterState {
  return freshState(channel, "feishu");
}

export const nullLogger = createNullLogger();

export class FakeNotifier {
  events: Array<{ event: string; text: string }> = [];
  async notify(event: string, text: string): Promise<void> {
    this.events.push({ event, text });
  }
}
