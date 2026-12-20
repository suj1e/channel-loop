import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { z } from "zod";
import type { AppConfig, ChannelConfig } from "./types.js";

const MatchSchema = z
  .object({
    name: z.string().optional(),
    type: z.enum(["dm", "group", "channel", "thread"]).optional(),
    nativeId: z.string().optional(),
  })
  .strict();

const ConversationSchema = z
  .object({
    id: z.string().min(1),
    match: MatchSchema,
    open: z
      .object({
        via: z.enum(["list-click", "url"]).optional(),
        url: z.string().url().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const DriverConfigSchema = z
  .object({
    cdpPort: z.number().int().positive().default(9333),
    chromePath: z.string().default("auto"),
    profileDir: z.string(),
    url: z.string().url(),
    headless: z.boolean().default(true),
    autoLaunch: z.boolean().default(true),
    launchArgs: z.array(z.string()).default([]),
    loginUrlPatterns: z.array(z.string()).default([]),
    selfName: z.string().optional(),
  })
  .passthrough();

const ChannelSchema = z
  .object({
    id: z.string().min(1),
    platform: z.string().min(1),
    driver: z.literal("browser-cdp").default("browser-cdp"),
    pollMs: z.number().int().min(1000).default(25000),
    driverConfig: DriverConfigSchema,
    conversations: z.array(ConversationSchema).min(1),
    screenshot: z
      .object({
        enabled: z.boolean().default(true),
        onNewMessage: z.boolean().default(true),
        onSend: z.boolean().default(true),
        keepDays: z.number().int().min(0).default(14),
      })
      .strict()
      .default({}),
    senderNameFallback: z.boolean().default(true),
    selectors: z.record(z.string()).optional(),
  })
  .strict();

const EndpointSchema = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["hc", "command", "file", "webhook"]),
    hcBin: z.string().default("hc"),
    target: z.string().optional(),
    format: z.string().optional(),
    maxChars: z.number().int().positive().default(6000),
    oneLine: z.boolean().default(false),
    command: z.string().optional(),
    args: z.array(z.string()).default([]),
    path: z.string().optional(),
    url: z.string().optional(),
  })
  .strict();

const RouteSchema = z
  .object({
    id: z.string().optional(),
    match: z
      .object({
        channel: z.string().optional(),
        conversation: z.string().optional(),
        types: z.array(z.enum(["text", "card", "image", "file", "audio", "system", "unknown"])).optional(),
        senderIsSelf: z.boolean().optional(),
        senderNames: z.array(z.string()).optional(),
        addressedOnly: z.boolean().optional(),
      })
      .strict(),
    endpoints: z.array(z.string().min(1)).min(1),
  })
  .strict();

const NotifierSchema = z
  .object({
    kind: z.enum(["hc", "stdout", "webhook"]),
    hcBin: z.string().default("hc"),
    target: z.string().optional(),
    events: z.array(z.string()).default(["login_lost", "page_changed", "disconnected", "recovered", "send_failed"]),
    url: z.string().optional(),
  })
  .strict();

const RawConfigSchema = z
  .object({
    version: z.literal(1),
    stateDir: z.string().default("~/.channel-loop"),
    logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
    dedupeWindowMs: z.number().int().min(0).default(15000),
    seenMax: z.number().int().min(100).default(3000),
    channels: z.array(ChannelSchema).min(1),
    endpoints: z.array(EndpointSchema).default([]),
    routes: z.array(RouteSchema).default([]),
    notifiers: z.array(NotifierSchema).default([]),
    access: z
      .object({
        allowedConversations: z.array(z.string()).default([]),
        allowedSenders: z.array(z.string()).default([]),
        requireMention: z.boolean().default(false),
        maxSendsPerMinute: z.number().int().min(0).default(12),
      })
      .strict()
      .default({}),
    input: z
      .object({
        stripPrefixes: z.array(z.string()).default([]),
      })
      .strict()
      .default({}),
    security: z
      .object({
        redactSecrets: z.boolean().default(true),
        logMessageText: z.boolean().default(true),
      })
      .strict()
      .default({}),
  })
  .strict();

export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function resolvePath(p: string, baseDir: string): string {
  const expanded = expandHome(p);
  return path.isAbsolute(expanded) ? expanded : path.resolve(baseDir, expanded);
}

export function interpolateEnv(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, def?: string) => {
    const val = env[name];
    if (val !== undefined && val !== "") return val;
    if (def !== undefined) return def;
    throw new Error(`Missing required environment variable: ${name}`);
  });
}

export function defaultConfigPath(): string {
  return process.env.CHANNEL_LOOP_CONFIG || path.join(os.homedir(), ".channel-loop", "config.yaml");
}

export interface LoadedConfig extends AppConfig {}

export function parseConfigText(raw: string, configPath: string, env: NodeJS.ProcessEnv = process.env): LoadedConfig {
  const interpolated = interpolateEnv(raw, env);
  let data: unknown;
  try {
    data = YAML.parse(interpolated);
  } catch (err) {
    throw new Error(`Invalid YAML in ${configPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = RawConfigSchema.safeParse(data);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`Invalid config: ${issues}`);
  }
  const cfg = parsed.data;
  const baseDir = path.dirname(path.resolve(configPath));
  const stateDir = resolvePath(cfg.stateDir, baseDir);
  const channels: ChannelConfig[] = cfg.channels.map((ch) => {
    const driverConfig = ch.driverConfig;
    return {
      id: ch.id,
      platform: ch.platform,
      driver: ch.driver,
      pollMs: ch.pollMs,
      driverConfig: {
        cdpPort: driverConfig.cdpPort,
        chromePath: driverConfig.chromePath,
        profileDir: resolvePath(driverConfig.profileDir, baseDir),
        url: driverConfig.url,
        headless: driverConfig.headless,
        autoLaunch: driverConfig.autoLaunch,
        launchArgs: driverConfig.launchArgs,
        loginUrlPatterns: driverConfig.loginUrlPatterns,
        ...(driverConfig.selfName ? { selfName: driverConfig.selfName } : {}),
      },
      conversations: ch.conversations,
      screenshot: ch.screenshot,
      senderNameFallback: ch.senderNameFallback,
      ...(ch.selectors ? { selectors: ch.selectors } : {}),
    };
  });
  // Ensure ids unique
  const channelIds = new Set<string>();
  for (const ch of channels) {
    if (channelIds.has(ch.id)) throw new Error(`Duplicate channel id: ${ch.id}`);
    channelIds.add(ch.id);
  }
  const endpointIds = new Set<string>();
  for (const ep of cfg.endpoints) {
    if (endpointIds.has(ep.id)) throw new Error(`Duplicate endpoint id: ${ep.id}`);
    endpointIds.add(ep.id);
  }
  for (const route of cfg.routes) {
    for (const id of route.endpoints) {
      if (!endpointIds.has(id)) throw new Error(`Route references unknown endpoint: ${id}`);
    }
  }
  for (const route of cfg.routes) {
    if (route.match.channel && !channelIds.has(route.match.channel)) {
      throw new Error(`Route references unknown channel: ${route.match.channel}`);
    }
  }
  return {
    version: 1,
    configPath: path.resolve(configPath),
    baseDir,
    stateDir,
    logLevel: cfg.logLevel,
    dedupeWindowMs: cfg.dedupeWindowMs,
    seenMax: cfg.seenMax,
    channels,
    endpoints: cfg.endpoints.map((ep) => ({
      ...ep,
      ...(ep.kind === "file" && ep.path ? { path: resolvePath(ep.path, baseDir) } : {}),
    })),
    routes: cfg.routes,
    notifiers: cfg.notifiers,
    access: cfg.access,
    input: cfg.input,
    security: cfg.security,
  };
}

export function loadConfig(
  configPath: string = defaultConfigPath(),
  env: NodeJS.ProcessEnv = process.env,
): LoadedConfig {
  const abs = path.resolve(expandHome(configPath));
  if (!fs.existsSync(abs)) {
    throw new Error(`Config not found: ${abs}. Run "channel-loop init" first or pass --config <path>.`);
  }
  const raw = fs.readFileSync(abs, "utf8");
  return parseConfigText(raw, abs, env);
}

export function ensureStateDirs(stateDir: string): void {
  for (const sub of ["state", "runtime", "logs", "media", "profiles", "locks"]) {
    fs.mkdirSync(path.join(stateDir, sub), { recursive: true });
  }
  try {
    fs.chmodSync(stateDir, 0o700);
  } catch {
    // best effort
  }
}

export const INIT_CONFIG_TEMPLATE = `# channel-loop config — fill in your own tenant URL / channel ids before running.
version: 1
stateDir: ~/.channel-loop
logLevel: info
dedupeWindowMs: 15000
seenMax: 3000

channels:
  - id: feishu-main
    platform: feishu
    driver: browser-cdp
    pollMs: 25000
    driverConfig:
      cdpPort: 9333
      chromePath: auto
      profileDir: ~/.channel-loop/profiles/feishu-main/chrome-profile
      url: https://<tenant>.feishu.cn/next/messenger/
      headless: true
      autoLaunch: true
      launchArgs:
        - --password-store=basic
        - --use-mock-keychain
        - --no-sandbox
      loginUrlPatterns:
        - accounts.feishu.cn
    conversations:
      - id: swarm
        match:
          name: swarm
          type: group
    screenshot:
      enabled: true
      onNewMessage: true
      onSend: true
      keepDays: 14
    senderNameFallback: true

endpoints:
  - id: hc-leader
    kind: hc
    hcBin: \${HC_BIN:-hc}
    target: t2n
    maxChars: 6000
    oneLine: false
    format: |
      【{conversationName}群消息】群：{conversationName} | 发送人：{sender}（对方） | 时间：{ts} | 原文：{text} | msg_id={msgId} | 检测时间={receivedAt}

routes:
  - match:
      channel: feishu-main
      conversation: swarm
    endpoints: [hc-leader]

notifiers:
  - kind: hc
    hcBin: \${HC_BIN:-hc}
    target: t2n
    events: [login_lost, page_changed, disconnected, recovered, send_failed]
  - kind: stdout
    events: [login_lost, page_changed, disconnected, recovered, send_failed]

access:
  allowedConversations: []
  allowedSenders: []
  requireMention: false
  maxSendsPerMinute: 12

input:
  stripPrefixes:
    - "[发飞书]"

security:
  redactSecrets: true
  logMessageText: true
`;
