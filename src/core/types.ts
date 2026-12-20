export type ConversationType = "dm" | "group" | "channel" | "thread";
export type MessageType = "text" | "card" | "image" | "file" | "audio" | "system" | "unknown";

export interface MediaRef {
  kind: "image" | "file" | "audio" | "video";
  path?: string;
  url?: string;
  name?: string;
  mime?: string;
  bytes?: number;
}

export interface Envelope {
  /** `${channel}:${msgId}` */
  key: string;
  channel: string;
  platform: string;
  driver: "browser-cdp";
  conversation: {
    id: string;
    name: string;
    type: ConversationType;
    threadId?: string;
  };
  sender: {
    id?: string;
    name: string;
    isSelf: boolean;
    kind: "human" | "agent" | "unknown";
  };
  msgId: string;
  replyTo?: string;
  text: string;
  media: MediaRef[];
  type: MessageType;
  ts?: string;
  receivedAt: string;
  addressed?: boolean;
  mentions?: string[];
  meta?: Record<string, unknown>;
}

export interface Capabilities {
  textIn: boolean;
  textOut: boolean;
  mediaIn: boolean;
  mediaOut: boolean;
  edit: boolean;
  delete: boolean;
  threads: boolean;
  reactions: boolean;
  readReceipt: boolean;
  multiConversation: boolean;
}

export type HealthStatus = "ok" | "degraded" | "login_lost" | "page_changed" | "disconnected" | "stopped";

export interface HealthReport {
  status: HealthStatus;
  detail?: string;
  checks?: Record<string, boolean>;
  screenshot?: string;
  at: string;
}

export interface Cursor {
  baselineDone: boolean;
  baselineAt?: string;
  lastSeenId?: string;
  lastSeenTs?: string;
  seenIds: string[];
  seq?: number;
}

export interface PollResult {
  messages: Envelope[];
  health: HealthReport;
}

export interface MediaInput {
  path: string;
  kind: "image" | "file";
  name?: string;
  caption?: string;
}

export interface OutboundMessage {
  channel: string;
  conversation: string;
  text?: string;
  media?: MediaInput[];
  replyTo?: string;
  threadId?: string;
  idempotencyKey?: string;
  dryRun?: boolean;
  confirm?: "readback" | "none";
}

export interface MessageRef {
  channel: string;
  conversation: string;
  msgId: string;
}

export interface SendResult {
  ok: boolean;
  channel: string;
  conversation: string;
  msgId?: string;
  ts?: string;
  screenshot?: string;
  deduped?: boolean;
  dryRun?: boolean;
  content?: string;
  error?: { code: string; message: string; retryable: boolean };
  attempts: number;
}

export interface AdapterContext {
  stateDir: string;
  mediaDir: string;
  logsDir: string;
  logger: Logger;
  signal: AbortSignal;
}

export interface DriverContext {
  channelId: string;
  stateDir: string;
  logsDir: string;
  logger: Logger;
}

export interface CdpPage {
  send(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<any>;
  evaluate<T = unknown>(expression: string): Promise<T>;
  screenshot(path: string): Promise<{ path: string; bytes: number }>;
  clickAt(x: number, y: number): Promise<void>;
  clickSelector(selector: string, opts?: { index?: number }): Promise<{ x: number; y: number; w: number; h: number }>;
  pressKey(key: string, opts?: { modifiers?: number }): Promise<void>;
  insertText(text: string): Promise<void>;
  setFileInput(selector: string, files: string[]): Promise<void>;
  wait(ms: number): Promise<void>;
  on(fn: (event: { method: string; params?: any }) => void): () => void;
  close(): void;
}

export interface BrowserCdpConfig {
  cdpPort: number;
  chromePath: string;
  profileDir: string;
  url: string;
  headless: boolean;
  autoLaunch: boolean;
  launchArgs: string[];
  loginUrlPatterns: string[];
  /** Discord/Feishu optional self display name for DOM self detection */
  selfName?: string;
}

export interface BrowserCdpDriver {
  readonly kind: "browser-cdp";
  init(cfg: BrowserCdpConfig, ctx: DriverContext): Promise<void>;
  ensureRunning(): Promise<boolean>;
  connect(targetUrlPattern?: RegExp): Promise<CdpPage>;
  health(): Promise<HealthReport>;
  close(): Promise<void>;
  /** Internal: lazily (re)connect and return a live page. */
  ensurePage(targetUrlPattern?: RegExp): Promise<CdpPage>;
}

export interface PollConversationConfig {
  id: string;
  match: { name?: string; type?: ConversationType; nativeId?: string };
  open?: { via?: "list-click" | "url"; url?: string };
}

export interface ChannelAdapter {
  readonly id: string;
  readonly platform: string;
  readonly driver: "browser-cdp";
  readonly capabilities: Capabilities;
  init(ctx: AdapterContext): Promise<void>;
  inspect(): Promise<HealthReport>;
  poll(conv: PollConversationConfig, cursor: Cursor): Promise<PollResult>;
  send(msg: OutboundMessage): Promise<SendResult>;
  /** Optional crash-recovery readback: check whether a message we may have sent is already in the DOM. */
  findSelfMessage?(conversation: string, text: string): Promise<{ msgId: string; ts?: string } | null>;
  /** Optional read-only deep check used by doctor. */
  checkConversation?(conv: PollConversationConfig): Promise<HealthReport>;
  close(): Promise<void>;
}

// ---------- Config (resolved) ----------

export interface SelectorsConfig {
  [key: string]: string;
}

export interface ChannelConfig {
  id: string;
  platform: string;
  driver: "browser-cdp";
  pollMs: number;
  driverConfig: BrowserCdpConfig;
  conversations: PollConversationConfig[];
  screenshot: { enabled: boolean; onNewMessage: boolean; onSend: boolean; keepDays: number };
  senderNameFallback: boolean;
  selectors?: SelectorsConfig;
}

export interface EndpointConfig {
  id: string;
  kind: "hc" | "command" | "file" | "webhook";
  hcBin: string;
  target?: string;
  format?: string;
  maxChars: number;
  oneLine: boolean;
  command?: string;
  args: string[];
  path?: string;
  url?: string;
}

export interface RouteRule {
  id?: string;
  match: {
    channel?: string;
    conversation?: string;
    types?: MessageType[];
    senderIsSelf?: boolean;
    senderNames?: string[];
    addressedOnly?: boolean;
  };
  endpoints: string[];
}

export interface NotifierConfig {
  kind: "hc" | "stdout" | "webhook";
  hcBin: string;
  target?: string;
  events: string[];
  url?: string;
}

export interface AppConfig {
  version: 1;
  configPath: string;
  baseDir: string;
  stateDir: string;
  logLevel: "debug" | "info" | "warn" | "error";
  dedupeWindowMs: number;
  seenMax: number;
  channels: ChannelConfig[];
  endpoints: EndpointConfig[];
  routes: RouteRule[];
  notifiers: NotifierConfig[];
  access: {
    allowedConversations: string[];
    allowedSenders: string[];
    requireMention: boolean;
    maxSendsPerMinute: number;
  };
  input: { stripPrefixes: string[] };
  security: { redactSecrets: boolean; logMessageText: boolean };
}

export interface OutboxRecord {
  key: string;
  hash: string;
  channel: string;
  conversation: string;
  textPreview: string;
  media: string[];
  state: "pending" | "sending" | "sent" | "failed";
  msgId?: string;
  ts?: string;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
  screenshot?: string;
  explicitKey?: boolean;
}

export interface AlertState {
  active: boolean;
  since?: string;
  detail?: string;
}

export interface AdapterState {
  schemaVersion: 1;
  channel: string;
  platform: string;
  driver: "browser-cdp";
  cursors: Record<string, Cursor>;
  outbox: OutboxRecord[];
  alerts: Record<string, AlertState>;
  stats: {
    messagesIn: number;
    sendsOk: number;
    sendsFailed: number;
    cycles: number;
    lastTickAt?: string;
    lastError?: string;
  };
  updatedAt: string;
}

export interface Logger {
  debug(event: string, data?: Record<string, unknown>): void;
  info(event: string, data?: Record<string, unknown>): void;
  warn(event: string, data?: Record<string, unknown>): void;
  error(event: string, err?: unknown, data?: Record<string, unknown>): void;
}

export interface AgentEndpoint {
  readonly id: string;
  readonly kind: string;
  deliver(env: Envelope): Promise<{ ok: boolean; detail?: string }>;
}
