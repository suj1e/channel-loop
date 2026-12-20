import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { INIT_CONFIG_TEMPLATE, defaultConfigPath, ensureStateDirs, expandHome, loadConfig } from "../core/config.js";
import { createAdapter, runDaemon } from "../core/daemon.js";
import { daemonInfoPath, ipcRequest, isPidAlive, readDaemonInfo } from "../core/ipc.js";
import { FileLogger } from "../core/logger.js";
import { FileLogger as LoggerCls } from "../core/logger.js";
import { sendWithOutbox } from "../core/send.js";
import { StateStore } from "../core/state-store.js";
import type {
  AppConfig,
  ChannelConfig,
  EndpointConfig,
  MediaInput,
  OutboundMessage,
  SendResult,
} from "../core/types.js";
import { buildLaunchArgs, findChrome } from "../drivers/cdp/chrome.js";
import { probeCdp } from "../drivers/cdp/client.js";

const VERSION = "0.1.0";

const BOOLEAN_FLAGS = new Set([
  "json",
  "once",
  "dry-run",
  "direct",
  "stdin",
  "force",
  "deep",
  "follow",
  "f",
  "help",
  "version",
]);
const MULTI_FLAGS = new Set(["media"]);

interface ParsedArgs {
  cmd: string;
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
}

export function parseArgv(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
      if (eq >= 0) {
        const val = arg.slice(eq + 1);
        if (MULTI_FLAGS.has(name)) pushMulti(flags, name, val);
        else flags[name] = val;
        continue;
      }
      if (BOOLEAN_FLAGS.has(name)) {
        flags[name] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        i += 1;
        if (MULTI_FLAGS.has(name)) pushMulti(flags, name, next);
        else flags[name] = next;
      } else if (MULTI_FLAGS.has(name)) {
        // no value
      } else {
        flags[name] = true;
      }
    } else if (arg === "-f") {
      flags.f = true;
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-v") {
      flags.version = true;
    } else {
      positionals.push(arg);
    }
  }
  return { cmd: positionals[0] ?? "", positionals: positionals.slice(1), flags };
}

function pushMulti(flags: Record<string, string | boolean | string[]>, name: string, val: string) {
  const prev = flags[name];
  if (Array.isArray(prev)) prev.push(val);
  else flags[name] = [val];
}

function flagStr(parsed: ParsedArgs, name: string): string | undefined {
  const v = parsed.flags[name];
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v[v.length - 1];
  return undefined;
}

function flagBool(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags[name] === true || parsed.flags[name] === "true";
}

function flagList(parsed: ParsedArgs, name: string): string[] {
  const v = parsed.flags[name];
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return [v];
  return [];
}

function out(text: string) {
  process.stdout.write(`${text}\n`);
}

function printHelp() {
  out(`channel-loop ${VERSION} — browser + real logged-in account loop channel bridge (Feishu, later Discord; no bots)

Usage:
  channel-loop <command> [options]

Commands:
  init [--state-dir <dir>] [--force]      Create state dirs and example config
  doctor [--config <path>] [--channel <id>] [--json]
  login [--config <path>] [--channel <id>]   Open headed Chrome to log in once
  run [--config <path>] [--channel <id>] [--once]
  status [--config <path>] [--json]
  send [--channel <id>] [--to <conversation>] (--text "..." | --stdin | --file <path>)
       [--media <path>]... [--idempotency-key <key>] [--dry-run] [--direct] [--json]
  channels list [--config <path>] [--json]
  state show [--config <path>] [--channel <id>] [--json]
  logs [--config <path>] [--lines N] [--follow]

Global:
  --config <path>    Config file (default: $CHANNEL_LOOP_CONFIG or ~/.channel-loop/config.yaml)
`);
}

function readConfigOrExit(parsed: ParsedArgs): AppConfig {
  const configPath = flagStr(parsed, "config") || defaultConfigPath();
  return loadConfig(configPath);
}

function cmdInit(parsed: ParsedArgs): number {
  const stateDir = expandHome(flagStr(parsed, "state-dir") || path.join(expandHome("~"), ".channel-loop"));
  ensureStateDirs(stateDir);
  const configPath = flagStr(parsed, "config") || path.join(stateDir, "config.yaml");
  const force = flagBool(parsed, "force");
  if (fs.existsSync(configPath) && !force) {
    out(`Config already exists: ${configPath} (use --force to overwrite)`);
  } else {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, INIT_CONFIG_TEMPLATE);
    out(`Wrote example config: ${configPath}`);
  }
  out(`State dir ready: ${stateDir}`);
  out("");
  const detectedChrome = findChrome("auto");
  out(`Detected Chrome: ${detectedChrome ?? "not found (set CHANNEL_LOOP_CHROME or driverConfig.chromePath)"}`);
  out("Next steps:");
  out("  1. Edit the config: set driverConfig.url (your tenant), conversation name, endpoints.");
  out("  2. Log in once (opens headed Chrome with the persistent profile; follow the prompts):");
  out(`       channel-loop login --config ${configPath}`);
  out("     (or copy an existing logged-in Chrome profile directory into:");
  out(`       ${path.join(stateDir, "profiles", "<channel-id>", "chrome-profile")})`);
  out(`  3. Check everything: channel-loop doctor --config ${configPath}`);
  out(`  4. Run the daemon:   channel-loop run --config ${configPath}`);
  out('  5. Send a message:  ./bin/feishu-send "..."   (repo-local script; run from repo root)');
  return 0;
}

interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  required: boolean;
}

function checkBinary(bin: string): { ok: boolean; detail: string } {
  const expanded = expandHome(bin);
  if (expanded.includes("/") || expanded.includes("\\")) {
    return fs.existsSync(expanded) ? { ok: true, detail: expanded } : { ok: false, detail: `not found: ${expanded}` };
  }
  const r = spawnSync(process.platform === "win32" ? "where" : "which", [expanded], { encoding: "utf8" });
  if (r.status === 0 && r.stdout.trim()) return { ok: true, detail: r.stdout.trim().split(/\r?\n/)[0] };
  return { ok: false, detail: `command not found in PATH: ${expanded}` };
}

async function cmdDoctor(parsed: ParsedArgs): Promise<number> {
  const checks: DoctorCheck[] = [];
  const add = (name: string, ok: boolean, detail: string, required = true) =>
    checks.push({ name, ok, detail, required });
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  add("node", nodeMajor >= 22, `Node ${process.version} (requires >=22)`);

  let config: AppConfig;
  try {
    config = loadConfig(flagStr(parsed, "config") || defaultConfigPath());
    add("config", true, config.configPath);
  } catch (e) {
    add("config", false, e instanceof Error ? e.message : String(e));
    return finishDoctor(checks, flagBool(parsed, "json"));
  }

  try {
    ensureStateDirs(config.stateDir);
    const probeFile = path.join(config.stateDir, "runtime", `.doctor-${process.pid}`);
    fs.writeFileSync(probeFile, "ok");
    fs.unlinkSync(probeFile);
    add("stateDir", true, config.stateDir);
  } catch (e) {
    add("stateDir", false, e instanceof Error ? e.message : String(e));
  }

  const only = flagStr(parsed, "channel");
  const channels = only ? config.channels.filter((c) => c.id === only) : config.channels;
  if (channels.length === 0) add("channel", false, `channel not found: ${only}`);

  for (const channel of channels) {
    const port = channel.driverConfig.cdpPort;
    const cdpUp = await probeCdp(port);
    add(
      `channel:${channel.id}:cdp`,
      cdpUp,
      cdpUp ? `127.0.0.1:${port} reachable` : `CDP not reachable on ${port}`,
      false,
    );
    if (!cdpUp) {
      const chrome = findChrome(channel.driverConfig.chromePath);
      add(
        `channel:${channel.id}:chrome`,
        !!chrome,
        chrome ?? "Chrome binary not found (set chromePath or CHANNEL_LOOP_CHROME)",
      );
    }
    const logsDir = path.join(config.stateDir, "logs");
    const logger = new LoggerCls({ level: "error", logsDir, echo: false });
    const ac = new AbortController();
    let adapter: ReturnType<typeof createAdapter> | undefined;
    try {
      adapter = createAdapter(channel);
      await adapter.init({
        stateDir: config.stateDir,
        mediaDir: path.join(config.stateDir, "media", channel.id),
        logsDir,
        logger,
        signal: ac.signal,
      });
      const health = await adapter.inspect();
      const ok = health.status === "ok";
      add(`channel:${channel.id}:inspect`, ok, `${health.status}${health.detail ? ` — ${health.detail}` : ""}`);
      if (ok) {
        for (const conv of channel.conversations) {
          if (adapter.checkConversation) {
            const hc = await adapter.checkConversation(conv);
            add(
              `channel:${channel.id}:conversation:${conv.id}`,
              hc.status === "ok",
              hc.status === "ok" ? `found conversation ${conv.id}` : `${hc.status} — ${hc.detail ?? ""}`,
            );
          }
        }
      }
    } catch (e) {
      add(`channel:${channel.id}:inspect`, false, e instanceof Error ? e.message : String(e));
    } finally {
      if (adapter) await adapter.close().catch(() => {});
    }
    const store = new StateStore(config.stateDir, channel.id, channel.platform);
    const st = store.load();
    add(
      `channel:${channel.id}:state`,
      st.schemaVersion === 1,
      `schemaVersion=${st.schemaVersion} cursors=${Object.keys(st.cursors).length} seen=${Object.values(
        st.cursors,
      ).reduce((n, c) => n + c.seenIds.length, 0)}`,
    );
  }

  for (const ep of config.endpoints) {
    if (ep.kind === "hc") {
      const r = checkBinary(ep.hcBin);
      add(`endpoint:${ep.id}:hcBin`, r.ok, r.detail);
      if (!ep.target) add(`endpoint:${ep.id}:target`, false, "hc endpoint missing target");
    } else if (ep.kind === "command") {
      add(`endpoint:${ep.id}:command`, !!ep.command, ep.command ?? "command endpoint missing command");
    } else if (ep.kind === "file") {
      add(`endpoint:${ep.id}:path`, !!ep.path, ep.path ?? "file endpoint missing path");
    } else {
      add(`endpoint:${ep.id}:kind`, false, `endpoint kind "${ep.kind}" supported in v0.1? (webhook planned)`, false);
    }
  }

  return finishDoctor(checks, flagBool(parsed, "json"));
}

function finishDoctor(checks: DoctorCheck[], json: boolean): number {
  if (json) {
    out(JSON.stringify({ ok: checks.every((c) => c.ok || !c.required), checks }, null, 2));
  } else {
    for (const c of checks) {
      const mark = c.ok ? "✓" : c.required ? "✗" : "!";
      out(`${mark} ${c.name}: ${c.detail}`);
    }
  }
  return checks.every((c) => c.ok || !c.required) ? 0 : 1;
}

async function cmdLogin(parsed: ParsedArgs): Promise<number> {
  const config = readConfigOrExit(parsed);
  const channelId = flagStr(parsed, "channel") || (config.channels.length === 1 ? config.channels[0].id : undefined);
  if (!channelId) {
    process.stderr.write("login: --channel is required when multiple channels are configured\n");
    return 2;
  }
  const channel = config.channels.find((c) => c.id === channelId);
  if (!channel) {
    process.stderr.write(`login: unknown channel "${channelId}"\n`);
    return 2;
  }
  ensureStateDirs(config.stateDir);
  const cfg = { ...channel.driverConfig, headless: false, autoLaunch: true };
  const bin = findChrome(cfg.chromePath);
  if (!bin) {
    process.stderr.write("login: Chrome/Chromium not found. Set driverConfig.chromePath or CHANNEL_LOOP_CHROME.\n");
    return 1;
  }
  fs.mkdirSync(cfg.profileDir, { recursive: true });
  out(`Launching Chrome for login:\n  binary: ${bin}\n  profile: ${cfg.profileDir}\n  url: ${cfg.url}`);
  const args = buildLaunchArgs(cfg);
  const child: ChildProcess = spawn(bin, args, { stdio: "ignore" });
  let spawnError: Error | undefined;
  child.on("error", (e) => {
    spawnError = e;
  });
  await new Promise((r) => setTimeout(r, 800));
  if (spawnError) {
    process.stderr.write(`login: failed to launch Chrome: ${spawnError.message}\n`);
    return 1;
  }
  if (!process.stdin.isTTY) {
    out("Non-interactive stdin: Chrome is running. Log in, then press Ctrl+C to close Chrome.");
    await new Promise<void>((resolve) => {
      const stop = () => {
        try {
          child.kill("SIGTERM");
        } catch {}
        resolve();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
    return 0;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  await rl.question(
    "Log in in the opened window (stay on the messenger page), then press Enter here to close Chrome...\n",
  );
  rl.close();
  try {
    child.kill("SIGTERM");
  } catch {}
  await new Promise((r) => setTimeout(r, 1500));
  out(`Closed Chrome. Verify with: channel-loop doctor --config ${config.configPath} --channel ${channelId}`);
  return 0;
}

async function cmdRun(parsed: ParsedArgs): Promise<number> {
  const config = readConfigOrExit(parsed);
  return runDaemon({
    config,
    onlyChannel: flagStr(parsed, "channel"),
    once: flagBool(parsed, "once"),
  });
}

function cmdStatus(parsed: ParsedArgs): number {
  const config = readConfigOrExit(parsed);
  const info = readDaemonInfo(config.stateDir);
  const running = !!info && isPidAlive(info.pid);
  let status: any = null;
  try {
    status = JSON.parse(fs.readFileSync(path.join(config.stateDir, "runtime", "status.json"), "utf8"));
  } catch {
    status = null;
  }
  const result = {
    running,
    pid: info?.pid ?? null,
    port: info?.port ?? null,
    channels: config.channels.map((c) => c.id),
    infoPath: daemonInfoPath(config.stateDir),
    status,
  };
  if (flagBool(parsed, "json")) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(`daemon: ${running ? `running pid=${info?.pid} port=${info?.port}` : "not running"}`);
    if (status?.channels) {
      for (const [id, ch] of Object.entries<any>(status.channels)) {
        const s = ch.stats ?? {};
        out(
          `channel ${id}: status=${ch.status} lastTick=${ch.lastTickAt ?? "-"} lastSeen=${ch.lastSeen ?? "-"} in=${s.messagesIn ?? 0} sent=${s.sendsOk ?? 0} failed=${s.sendsFailed ?? 0}`,
        );
      }
    } else {
      out("no runtime/status.json yet");
    }
  }
  return 0;
}

function readSendText(parsed: ParsedArgs): string {
  const file = flagStr(parsed, "file");
  if (file) {
    return fs.readFileSync(expandHome(file), "utf8");
  }
  const text = flagStr(parsed, "text");
  if (text !== undefined) return text;
  if (flagBool(parsed, "stdin")) {
    try {
      return fs.readFileSync(0, "utf8");
    } catch {
      return "";
    }
  }
  return "";
}

function mediaKind(file: string): "image" | "file" {
  const ext = path.extname(file).toLowerCase();
  return [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"].includes(ext) ? "image" : "file";
}

async function cmdSend(parsed: ParsedArgs): Promise<number> {
  const config = readConfigOrExit(parsed);
  const channelId = flagStr(parsed, "channel") || (config.channels.length === 1 ? config.channels[0].id : undefined);
  if (!channelId) {
    process.stderr.write("send: --channel is required when multiple channels are configured\n");
    return 2;
  }
  const channel = config.channels.find((c) => c.id === channelId);
  if (!channel) {
    process.stderr.write(`send: unknown channel "${channelId}"\n`);
    return 2;
  }
  let conversation = flagStr(parsed, "to");
  if (!conversation) {
    if (channel.conversations.length === 1) {
      conversation = channel.conversations[0].id;
    } else {
      process.stderr.write("send: --to <conversation> is required when multiple conversations are configured\n");
      return 2;
    }
  }
  let text = readSendText(parsed);
  text = text.replace(/^\uFEFF/, "");
  for (const prefix of config.input.stripPrefixes) {
    if (prefix && text.trimStart().startsWith(prefix)) {
      text = text.trimStart().slice(prefix.length);
      break;
    }
  }
  text = text.replace(/^\s+/, "").replace(/\s+$/, "");
  const mediaFiles = flagList(parsed, "media").map((p) => path.resolve(expandHome(p)));
  const media: MediaInput[] = mediaFiles.map((p) => ({ path: p, kind: mediaKind(p) }));
  const idem = flagStr(parsed, "idempotency-key");
  const msg: OutboundMessage = {
    channel: channelId,
    conversation,
    ...(text ? { text } : {}),
    ...(media.length ? { media } : {}),
    ...(idem ? { idempotencyKey: idem } : {}),
  };

  const jsonOut = flagBool(parsed, "json");
  const finish = (res: SendResult): number => {
    if (jsonOut) out(JSON.stringify(res, null, 2));
    else if (res.ok) {
      out(
        `send ok${res.dryRun ? " (dry-run)" : ""}${res.deduped ? " (deduped)" : ""}: channel=${res.channel} conversation=${res.conversation} msgId=${res.msgId ?? "-"}${
          res.screenshot ? ` screenshot=${res.screenshot}` : ""
        }`,
      );
    } else {
      process.stderr.write(
        `send failed: ${res.error?.code ?? "unknown"}: ${res.error?.message ?? ""} (retryable=${res.error?.retryable ?? false})\n`,
      );
    }
    return res.ok ? 0 : 1;
  };

  if (flagBool(parsed, "dry-run")) {
    if (!text.trim() && media.length === 0) {
      return finish({
        ok: false,
        channel: channelId,
        conversation,
        attempts: 0,
        error: { code: "invalid_input", message: "empty message", retryable: false },
      });
    }
    return finish({
      ok: true,
      channel: channelId,
      conversation,
      dryRun: true,
      content: text,
      attempts: 0,
    });
  }

  const info = readDaemonInfo(config.stateDir);
  if (info && isPidAlive(info.pid)) {
    try {
      const res = (await ipcRequest(info, "POST", "/send", {
        channel: channelId,
        conversation,
        text,
        ...(media.length ? { media } : {}),
        ...(idem ? { idempotencyKey: idem } : {}),
      })) as SendResult;
      return finish(res);
    } catch (e) {
      process.stderr.write(`send: daemon IPC failed: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    }
  }

  if (flagBool(parsed, "direct")) {
    const store = new StateStore(config.stateDir, channel.id, channel.platform);
    const state = store.load();
    const logger = new FileLogger({
      level: config.logLevel,
      logsDir: path.join(config.stateDir, "logs"),
      echo: false,
      logMessageText: config.security.logMessageText,
      redactSecrets: config.security.redactSecrets,
    });
    const ac = new AbortController();
    const adapter = createAdapter(channel);
    try {
      await adapter.init({
        stateDir: config.stateDir,
        mediaDir: path.join(config.stateDir, "media", channel.id),
        logsDir: path.join(config.stateDir, "logs"),
        logger,
        signal: ac.signal,
      });
      const res = await sendWithOutbox(
        { adapter, stateStore: store, state, channelConfig: channel, config, logger },
        msg,
      );
      return finish(res);
    } finally {
      await adapter.close().catch(() => {});
    }
  }

  process.stderr.write(
    `send: daemon is not running (no live ${daemonInfoPath(config.stateDir)}). Start "channel-loop run" or pass --direct.\n`,
  );
  return 1;
}

function cmdChannels(parsed: ParsedArgs): number {
  const sub = parsed.positionals[0] || "list";
  if (sub !== "list") {
    process.stderr.write(`channels: unknown subcommand "${sub}" (supported: list)\n`);
    return 2;
  }
  const config = readConfigOrExit(parsed);
  const data = config.channels.map((c) => ({
    id: c.id,
    platform: c.platform,
    driver: c.driver,
    pollMs: c.pollMs,
    cdpPort: c.driverConfig.cdpPort,
    profileDir: c.driverConfig.profileDir,
    conversations: c.conversations.map((conv) => ({ id: conv.id, match: conv.match })),
  }));
  if (flagBool(parsed, "json")) out(JSON.stringify(data, null, 2));
  else {
    for (const c of data) {
      out(`${c.id} [${c.platform}/${c.driver}] pollMs=${c.pollMs} port=${c.cdpPort} profile=${c.profileDir}`);
      for (const conv of c.conversations) out(`  - ${conv.id}: ${JSON.stringify(conv.match)}`);
    }
  }
  return 0;
}

function cmdStateShow(parsed: ParsedArgs): number {
  const config = readConfigOrExit(parsed);
  const only = flagStr(parsed, "channel");
  const channels = only ? config.channels.filter((c) => c.id === only) : config.channels;
  const summary = channels.map((c) => {
    const store = new StateStore(config.stateDir, c.id, c.platform);
    const st = store.load();
    return {
      channel: c.id,
      schemaVersion: st.schemaVersion,
      cursors: Object.fromEntries(
        Object.entries(st.cursors).map(([k, v]) => [
          k,
          {
            baselineDone: v.baselineDone,
            seen: v.seenIds.length,
            lastSeenId: v.lastSeenId ?? null,
            lastSeenTs: v.lastSeenTs ?? null,
          },
        ]),
      ),
      stats: st.stats,
      alerts: st.alerts,
      outbox: st.outbox.slice(-10).map((r) => ({
        key: r.key,
        state: r.state,
        msgId: r.msgId ?? null,
        attempts: r.attempts,
        textPreview: r.textPreview,
      })),
      updatedAt: st.updatedAt,
    };
  });
  if (flagBool(parsed, "json")) out(JSON.stringify(summary, null, 2));
  else {
    for (const s of summary) {
      out(
        `channel ${s.channel}: schema=${s.schemaVersion} cycles=${s.stats.cycles} in=${s.stats.messagesIn} sent=${s.stats.sendsOk} failed=${s.stats.sendsFailed}`,
      );
      for (const [id, c] of Object.entries<any>(s.cursors)) {
        out(`  cursor ${id}: baseline=${c.baselineDone} seen=${c.seen} lastSeen=${c.lastSeenId ?? "-"}`);
      }
      const active = Object.entries<any>(s.alerts).filter(([, a]) => a?.active);
      if (active.length) out(`  active alerts: ${active.map(([k]) => k).join(", ")}`);
      if (s.outbox.length) {
        out(`  recent outbox: ${s.outbox.map((o: any) => `${o.state}:${o.msgId ?? "-"}`).join(" | ")}`);
      }
    }
  }
  return 0;
}

async function cmdLogs(parsed: ParsedArgs): Promise<number> {
  const config = readConfigOrExit(parsed);
  const logFile = path.join(config.stateDir, "logs", "daemon.log");
  if (!fs.existsSync(logFile)) {
    process.stderr.write(`no log file yet: ${logFile}\n`);
    return 0;
  }
  const lines = Number(flagStr(parsed, "lines") || 50);
  const content = fs.readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean);
  out(content.slice(-lines).join("\n"));
  if (flagBool(parsed, "follow")) {
    let offset = fs.statSync(logFile).size;
    await new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        try {
          const size = fs.statSync(logFile).size;
          if (size > offset) {
            const fd = fs.openSync(logFile, "r");
            const buf = Buffer.alloc(size - offset);
            fs.readSync(fd, buf, 0, buf.length, offset);
            fs.closeSync(fd);
            offset = size;
            process.stdout.write(buf.toString("utf8"));
          } else if (size < offset) {
            offset = size;
          }
        } catch {
          // ignore
        }
      }, 500);
      const stop = () => {
        clearInterval(timer);
        resolve();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
  }
  return 0;
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const parsed = parseArgv(argv);
  if (flagBool(parsed, "version")) {
    out(VERSION);
    return 0;
  }
  if (flagBool(parsed, "help") || !parsed.cmd) {
    printHelp();
    return 0;
  }
  switch (parsed.cmd) {
    case "init":
      return cmdInit(parsed);
    case "doctor":
      return cmdDoctor(parsed);
    case "login":
      return cmdLogin(parsed);
    case "run":
      return cmdRun(parsed);
    case "status":
      return cmdStatus(parsed);
    case "send":
      return cmdSend(parsed);
    case "channels":
      return cmdChannels(parsed);
    case "state":
      if (parsed.positionals[0] !== "show") {
        process.stderr.write('state: supported subcommand is "show"\n');
        return 2;
      }
      return cmdStateShow(parsed);
    case "logs":
      return cmdLogs(parsed);
    default:
      process.stderr.write(`unknown command: ${parsed.cmd}\n`);
      printHelp();
      return 2;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`fatal: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
