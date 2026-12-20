import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import type { AgentEndpoint, EndpointConfig, Envelope, NotifierConfig } from "./types.js";
import type { Logger } from "./types.js";

export function renderTemplate(template: string, env: Envelope): string {
  const vars: Record<string, string> = {
    channel: env.channel,
    platform: env.platform,
    conversationId: env.conversation.id,
    conversationName: env.conversation.name,
    conversationType: env.conversation.type,
    sender: env.sender.name,
    ts: env.ts ?? "",
    text: env.text,
    msgId: env.msgId,
    receivedAt: env.receivedAt,
    type: env.type,
  };
  return template.replace(/\{(\w+)\}/g, (m, key: string) => (key in vars ? vars[key] : m));
}

export function formatEnvelopeText(ep: EndpointConfig, env: Envelope): string {
  const template = ep.format ?? "【{conversationName}】{sender}: {text} | msg_id={msgId} | {receivedAt}";
  let text = renderTemplate(template, env);
  if (ep.oneLine) text = text.replace(/\r?\n/g, " ⏎ ");
  text = text.replace(/^\s+/, "").trimEnd();
  if (text.length > ep.maxChars) {
    const total = env.text.length;
    text = `${text.slice(0, Math.max(0, ep.maxChars - 24))}…（已截断，全长 ${total} 字）`;
  }
  return text;
}

export function runProcess(
  bin: string,
  args: string[],
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; stdin?: string } = {},
): Promise<{ ok: boolean; stdout: string; stderr: string; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let out = "";
    let err = "";
    let child: ChildProcess;
    try {
      child = spawn(bin, args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: opts.env ?? process.env,
      });
    } catch (e) {
      resolve({ ok: false, stdout: "", stderr: "", error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {}
      resolve({ ok: false, stdout: out, stderr: err, error: `timeout after ${opts.timeoutMs ?? 30000}ms` });
    }, opts.timeoutMs ?? 30000);
    child.stdout?.on("data", (d) => {
      out += String(d);
    });
    child.stderr?.on("data", (d) => {
      err += String(d);
    });
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: false, stdout: out, stderr: err, error: e.message });
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout: out, stderr: err, ...(code === 0 ? {} : { error: `exit code ${code}` }) });
    });
    if (opts.stdin !== undefined) {
      try {
        child.stdin?.write(opts.stdin);
        child.stdin?.end();
      } catch {
        // ignore EPIPE
      }
    } else {
      try {
        child.stdin?.end();
      } catch {}
    }
  });
}

export class HcEndpoint implements AgentEndpoint {
  readonly id: string;
  readonly kind = "hc";
  private readonly cfg: EndpointConfig;

  constructor(cfg: EndpointConfig) {
    this.id = cfg.id;
    this.cfg = cfg;
  }

  async deliver(env: Envelope): Promise<{ ok: boolean; detail?: string }> {
    if (!this.cfg.target) return { ok: false, detail: "hc endpoint missing target" };
    const text = formatEnvelopeText(this.cfg, env);
    const r = await runProcess(this.cfg.hcBin, ["send", this.cfg.target, text], { timeoutMs: 30000 });
    return r.ok ? { ok: true } : { ok: false, detail: r.error || r.stderr.slice(0, 200) };
  }
}

export class CommandEndpoint implements AgentEndpoint {
  readonly id: string;
  readonly kind = "command";
  private readonly cfg: EndpointConfig;

  constructor(cfg: EndpointConfig) {
    this.id = cfg.id;
    this.cfg = cfg;
  }

  async deliver(env: Envelope): Promise<{ ok: boolean; detail?: string }> {
    if (!this.cfg.command) return { ok: false, detail: "command endpoint missing command" };
    const r = await runProcess(this.cfg.command, this.cfg.args, {
      timeoutMs: 30000,
      env: { ...process.env, CHANNEL_LOOP_ENVELOPE: JSON.stringify(env) },
      stdin: `${JSON.stringify(env)}\n`,
    });
    return r.ok ? { ok: true } : { ok: false, detail: r.error || r.stderr.slice(0, 200) };
  }
}

export class FileEndpoint implements AgentEndpoint {
  readonly id: string;
  readonly kind = "file";
  private readonly cfg: EndpointConfig;

  constructor(cfg: EndpointConfig) {
    this.id = cfg.id;
    this.cfg = cfg;
  }

  async deliver(env: Envelope): Promise<{ ok: boolean; detail?: string }> {
    if (!this.cfg.path) return { ok: false, detail: "file endpoint missing path" };
    try {
      fs.mkdirSync(requireDir(this.cfg.path), { recursive: true });
      fs.appendFileSync(this.cfg.path, `${JSON.stringify(env)}\n`);
      return { ok: true };
    } catch (e) {
      return { ok: false, detail: e instanceof Error ? e.message : String(e) };
    }
  }
}

function requireDir(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return idx > 0 ? filePath.slice(0, idx) : ".";
}

export class UnsupportedEndpoint implements AgentEndpoint {
  readonly id: string;
  readonly kind: string;
  constructor(id: string, kind: string) {
    this.id = id;
    this.kind = kind;
  }
  async deliver(): Promise<{ ok: boolean; detail?: string }> {
    return { ok: false, detail: `endpoint kind "${this.kind}" is not implemented in v0.1` };
  }
}

export function buildEndpoints(configs: EndpointConfig[]): Map<string, AgentEndpoint> {
  const map = new Map<string, AgentEndpoint>();
  for (const cfg of configs) {
    if (cfg.kind === "hc") map.set(cfg.id, new HcEndpoint(cfg));
    else if (cfg.kind === "command") map.set(cfg.id, new CommandEndpoint(cfg));
    else if (cfg.kind === "file") map.set(cfg.id, new FileEndpoint(cfg));
    else map.set(cfg.id, new UnsupportedEndpoint(cfg.id, cfg.kind));
  }
  return map;
}

export class Notifier {
  private readonly notifiers: NotifierConfig[];
  private readonly logger: Logger;
  private readonly echo: boolean;

  constructor(notifiers: NotifierConfig[], logger: Logger, opts: { echo?: boolean } = {}) {
    this.notifiers = notifiers;
    this.logger = logger;
    this.echo = opts.echo ?? true;
  }

  async notify(event: string, text: string): Promise<void> {
    for (const n of this.notifiers) {
      if (n.events.length > 0 && !n.events.includes(event)) continue;
      try {
        if (n.kind === "stdout") {
          if (this.echo) process.stdout.write(`[notify:${event}] ${text}\n`);
          continue;
        }
        if (n.kind === "hc") {
          if (!n.target) {
            this.logger.warn("notifier.hc.missing_target", { event });
            continue;
          }
          const r = await runProcess(n.hcBin, ["send", n.target, text], { timeoutMs: 30000 });
          if (!r.ok) this.logger.warn("notifier.hc.failed", { event, detail: r.error || r.stderr.slice(0, 200) });
          continue;
        }
        this.logger.warn("notifier.unsupported", { event, kind: n.kind });
      } catch (e) {
        this.logger.warn("notifier.error", { event, detail: e instanceof Error ? e.message : String(e) });
      }
    }
  }
}
