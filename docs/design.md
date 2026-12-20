# channel-loop：通用 loop 渠道器设计文档

- 日期：2026-12-20（第二版，按用户拍板修订）
- 配套调研：`./research.md`（现有飞书桥剖析、竞品与路线对比）
- 状态：设计稿（未创建远端仓库、未 push、未写完整实现）
- 定位：**以现有 `~/herdr-worker/feishu-login` 桥（loop + 浏览器 CDP + 真实登录态 + 状态/去重 + 发送确认 + 截图审计）为蓝本，抽象出可开源的通用「IM ↔ agent」loop 渠道器内核。所有渠道 adapter 默认且只走「浏览器 + 真实登录账号 + CDP 操控」：Feishu 是第一个 adapter（复用现有 CDP 桥方案），Discord 是第二个 adapter（浏览器登录真人账号 + CDP 操控 Discord 网页版聊天 UI）。不接 bot token、不建 bot 应用、不做官方 bot gateway/官方 API 路线。**

---

## 1. 项目定位

### 1.1 一句话

> **channel-loop** 是一个自托管的渠道 loop 器：用真实登录态的浏览器（Chrome/Chromium + CDP）持续盯着你的 IM 会话，把新消息按规则归一化成统一信封推给本地 agent（hc 终端 / pi session / 任意命令），并让 agent 通过一条稳定 CLI 把文本、图片发回会话——全程有游标、去重、幂等、发送读回执、告警与审计。

### 1.2 为什么值得开源（差异化）

- 开源 AGENT↔IM 桥几乎全是 **官方 bot token / 建应用 / 事件流** 路线（cc-connect 16.7k★、lark-coding-agent-bridge 2.9k★、botmux 2.5k★、lark-cli 18.4k★）。
- 本项目 **只做浏览器 + 真实登录态**：免建应用、免审核、免拉机器人，真实账号可进任意群聊/私聊，能发文本+图片，适合个人/小团队自托管与内部自动化。这条路线在开源里基本空白（Discord 侧仅有 `Giathinh1234/bty` 这类 ≤50★ 的零散 CDP 工具）。
- 内核与渠道 DOM 适配分层：通用 `BrowserCdpDriver` + 各渠道 `adapters/<channel>-cdp/{selectors,parse,send,media}`，以后加其他网页版 IM 只需写适配层。

### 1.3 名字候选

| 候选 | 评价 |
|---|---|
| **`channel-loop`**（推荐，默认采用） | 直译「loop 渠道器」，与当前工作目录一致；npm 包名/bin 名直观；GitHub 搜索友好 |
| `loop-channel` | 语义相近，读起来略绕；备选 |
| `channelloop` | 连写，作为 npm scope/域名备选 |
| `looprelay` | 更强调中继，弱化「loop 轮询」特色 |
| `channelkit` | 太泛，易与前端/设计工具撞名 |

**默认建议**：仓库 `channel-loop`，npm 包 `channel-loop`，CLI 二进制 `channel-loop`（可加 `cloop` 短别名），License **MIT**。

### 1.4 设计原则

1. **只做浏览器 + 真实登录账号**：`browser-cdp` 是唯一 driver 路线；不提供 bot/官方 API/lark-cli/OAuth/selfbot token 入口（见 §8.7 非目标）。
2. **内核不知道平台 DOM**：通用 `BrowserCdpDriver`（连接/启动/页面操作）与渠道适配层（选择器/解析/发送/媒体）分离；Feishu 与 Discord 共用同一个 driver。
3. **配置驱动，零硬编码业务**：群名/频道、终端名、转发规则、汇报文案、告警目标全在配置文件；换场景不改代码。
4. **内核不知道 hc/pi**：内核只产出 `Envelope`；hc/pi/命令/Webhook 都是可插拔 `Endpoint`。
5. **显式发送，不自作主张**：内核默认只收不自动回；发消息必须走显式 `send` CLI/IPC，并有幂等键与读回执。
6. **状态可恢复、可审计**：原子写、schema 版本、outbox 状态机、结构化日志、截图留证。
7. **最小依赖**：core 零重依赖（不依赖 Puppeteer/Playwright，沿用并强化现有手写 CDP 客户端）；Node ≥22 原生 fetch/WebSocket；不引入 `discord.js` 等平台 SDK。
8. **能力诚实**：每个 adapter 显式声明 capabilities，不支持的能力返回明确错误而不是假装成功；未实测的 Discord 选择器标注为待验证。

---

## 2. 总体架构

```
                    ┌──────────────────────────────────────────────────────────┐
                    │                 channel-loop daemon                      │
                    │                                                          │
  ┌────────────┐    │  ┌──────────────────┐        ┌──────────────────────┐    │
  │ Chrome A   │    │  │ Feishu adapter   │        │ LoopRunner           │    │
  │ persistent │CDP │  │ (feishu-cdp)     │◀──────▶│  poll tick / baseline│    │
  │ profile    │◀──▶│  │ selectors/parse/ │        │  cursor / health     │    │
  │ (feishu)   │    │  │ send/media       │        │  alert / backoff     │    │
  └────────────┘    │  └────────┬─────────┘        └──────────┬───────────┘    │
                    │           │ Envelope[]                  │                │
  ┌────────────┐    │           ▼                             ▼                │
  │ Chrome B   │    │  ┌──────────────────┐        ┌──────────────────────┐    │
  │ persistent │CDP │  │ Discord adapter  │        │ IngressQueue         │    │
  │ profile    │◀──▶│  │ (discord-cdp)    │───────▶│ → Router → dedupe    │    │
  │ (discord)  │    │  │ selectors/parse/ │        │ → Endpoints          │    │
  └────────────┘    │  │ send/media       │        └──────────┬───────────┘    │
                    │  └──────────────────┘                   ▼                │
  ┌────────────┐    │  ┌──────────────────┐        ┌──────────────────────┐    │
  │ CLI / agent│IPC │  │ BrowserCdpDriver │        │ Outbox               │    │
  │ send/status│◀──▶│  │ (shared: client, │        │ idempotency / retry  │    │
  └────────────┘    │  │ chrome lifecycle,│        └──────────┬───────────┘    │
                    │  │ page ops)        │        ┌──────────▼───────────┐    │
                    │  └──────────────────┘        │ Endpoints: hc /      │    │
                    │                              │ command / file / ... │    │
                    │  StateStore · Logger · Health · Notifier · Lock · IPC │
                    └──────────────────────────────────────────────────────────┘
```

### 2.1 分层职责

| 层 | 模块 | 职责 |
|---|---|---|
| 浏览器连接层 | **BrowserCdpDriver** | 通用 CDP 客户端（`send/evaluate/screenshot/click/type/pressKey/fileInput/...`）+ Chrome 生命周期（探测/自动查找/启动/持久 profile/端口/健康）；由现有 `lib-cdp.mjs` + `start-chrome.sh` 提升 |
| 渠道 DOM 适配层 | **ChannelAdapter**（`feishu-cdp`、`discord-cdp`） | 该 IM 网页版的会话定位、登录/页面检测、消息提取与归一化、输入/发送/读回、媒体发送、选择器表与健康自检 |
| 内核层 | **LoopRunner / Ingress / Router / Outbox / StateStore** | 轮询驱动、首次基线、游标去重、路由过滤、幂等发送、重试、状态持久化、告警、日志 |
| 接入层 | **Endpoint / Notifier / IPC / CLI** | 把 Envelope 投递给 hc 终端/命令/文件/webhook；接收 agent 的 `send` 请求；输出状态与日志 |

**多渠道并发模型**：每个 channel 配置对应一个 adapter 实例和一份 Chrome profile（可独立端口/独立目录）。默认**一个渠道一个持久 Chrome**（飞书与 Discord 登录态/页面互不干扰，故障隔离）；`BrowserCdpDriver` 同一套代码可按 `channelId` 启动多个浏览器进程。v0.1 只启用一个 feishu channel；v0.2 支持 feishu + discord 并行。

---

## 3. 核心抽象

> 代码骨架另见 `./skeleton/types.ts` 与 `./skeleton/config.example.yaml`。

### 3.1 统一消息 Envelope

```ts
export type Platform = 'feishu' | 'discord' | (string & {});
export type ConversationType = 'dm' | 'group' | 'channel' | 'thread';
export type MessageType = 'text' | 'card' | 'image' | 'file' | 'audio' | 'system' | 'unknown';

export interface MediaRef {
  kind: 'image' | 'file' | 'audio' | 'video';
  path?: string;          // 已下载到本地的路径（若 adapter 支持下载）
  url?: string;           // 平台内 URL/引用（可能需登录态才能访问）
  name?: string;
  mime?: string;
  bytes?: number;
}

export interface Envelope {
  /** 稳定消息键：`${channel}:${msgId}`（msgId 为平台原生 id，如飞书 DOM data-id / Discord message snowflake） */
  key: string;
  channel: string;        // 配置里的 channel id，如 "feishu-main"
  platform: Platform;     // "feishu" | "discord"
  driver: 'browser-cdp';
  conversation: {
    id: string;           // 配置里的会话 id（如 "swarm" / "discord-general"）
    name: string;
    type: ConversationType;
    threadId?: string;
  };
  sender: {
    id?: string;
    name: string;
    isSelf: boolean;
    kind: 'human' | 'agent' | 'unknown';
  };
  msgId: string;
  replyTo?: string;
  text: string;
  media: MediaRef[];
  type: MessageType;
  ts?: string;            // 平台展示时间（原样字符串，如 "6:46 PM" 或 ISO datetime）
  receivedAt: string;     // ISO，本机检测时间
  addressed?: boolean;    // 群里 @我 / 回复我 / 私聊 → true（DOM 能解析时填）
  mentions?: string[];
  meta?: Record<string, unknown>;
}
```

要点：
- `msgId` 直接用平台消息 id（飞书 DOM `data-id`；Discord 消息 DOM `li#chat-messages-<channelId>-<messageId>` 中的 messageId 部分），天然唯一、跨重启稳定；`key` 用于状态去重。
- `replyTo`、`threadId`、`media`、`addressed` 均先留字段；v0.1 飞书允许只填 `text/type/sender/msgId/ts`；Discord v0.2 按网页 DOM 实际可解析程度填，不假装支持。
- 原始 DOM 数据默认不进 Envelope（避免日志泄漏），排障时 `--debug-raw` 落盘。

### 3.2 ChannelAdapter 与 BrowserCdpDriver

```ts
export interface Capabilities {
  textIn: boolean;
  textOut: boolean;
  mediaIn: boolean;
  mediaOut: boolean;
  edit: boolean;
  delete: boolean;
  threads: boolean;
  reactions: boolean;
  readReceipt: boolean;   // 能读回自己发出的消息作为发送确认（飞书 CDP / Discord 网页均设计为 true）
  multiConversation: boolean;
}

export interface HealthReport {
  status: 'ok' | 'degraded' | 'login_lost' | 'page_changed' | 'disconnected' | 'stopped';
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
  seenIds: string[];      // bounded ring（默认 3000）
  seq?: number;           // 预留：若未来有单调序号可用
}

export interface ConversationConfig {
  id: string;              // 会话逻辑 id（路由/state 键）
  match: { name?: string; type?: ConversationType; nativeId?: string };
  open?: { via?: 'list-click' | 'url'; url?: string };  // Discord 建议直接 url 打开频道
}

export interface PollResult {
  messages: Envelope[];    // 当前 DOM 窗口抓到的消息（内核按 msgId 差集）
  health: HealthReport;
}

export interface MediaInput {
  path: string;
  kind: 'image' | 'file' | 'audio' | 'video';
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
  confirm?: 'readback' | 'none';
}

export interface SendResult {
  ok: boolean;
  channel: string;
  conversation: string;
  msgId?: string;
  ts?: string;
  screenshot?: string;
  deduped?: boolean;
  error?: { code: string; message: string; retryable: boolean };
  attempts: number;
}

export interface ChannelAdapter {
  readonly id: string;
  readonly platform: Platform;
  readonly driver: 'browser-cdp';
  readonly capabilities: Capabilities;

  init(ctx: AdapterContext): Promise<void>;
  inspect(): Promise<HealthReport>;                         // 登录/页面/选择器自检（doctor/告警用）
  poll(conv: ConversationConfig, cursor: Cursor): Promise<PollResult>;
  send(msg: OutboundMessage): Promise<SendResult>;
  edit?(ref: MessageRef, patch: { text?: string }): Promise<SendResult>;
  uploadMedia?(input: MediaInput): Promise<MediaRef>;
  close(): Promise<void>;
}
```

`BrowserCdpDriver`（唯一 driver，接口保持通用以便未来加入其他浏览器传输）：

```ts
export interface BrowserCdpDriver {
  readonly kind: 'browser-cdp';
  init(cfg: BrowserCdpConfig, ctx: DriverContext): Promise<void>;
  ensureRunning(): Promise<boolean>;          // 探测端口 → 查找 Chrome → 启动持久 profile → 等就绪
  connect(targetUrlPattern?: RegExp): Promise<CdpPage>;
  health(): Promise<HealthReport>;
  close(): Promise<void>;
}

export interface CdpPage {
  send(method: string, params?: object, timeoutMs?: number): Promise<any>;
  evaluate<T = unknown>(expression: string): Promise<T>;
  screenshot(path: string): Promise<{ path: string; bytes: number }>;
  clickAt(x: number, y: number): Promise<void>;
  clickSelector(selector: string, opts?: { index?: number }): Promise<Rect>;
  pressKey(key: string, opts?: { modifiers?: number }): Promise<void>;
  insertText(text: string): Promise<void>;
  setFileInput(selector: string, files: string[]): Promise<void>;  // DOM.setFileInputFiles
  wait(ms: number): Promise<void>;
  on(fn: (event: { method: string; params?: unknown }) => void): () => void;
  close(): void;
}
```

设计要点：
- **Adapter 与 Driver 分离**：飞书与 Discord 共用 `BrowserCdpDriver`（启动/连接/截图/点击/输入/文件注入），差异全部在 `selectors.ts`、`parse.ts`、`send.ts`、`media.ts`。
- **轮询模型统一**：浏览器 DOM 无可靠平台游标，`poll()` 返回当前可见快照（虚拟滚动只渲染窗口内消息），内核用 `seenIds` 做差集——与现有飞书桥一致。未来若需实时性可加 CDP `Runtime.evaluate` 内的 MutationObserver 桥接（作为优化，不改变接口）。
- **页面定位**：每个 channel 固定一个 Chrome profile + CDP 端口；`ensureRunning()` 自动启动/重连（沿用现实现）；`Page.navigate` 到配置 URL 或点击会话列表；找不到页面/登录失效有明确 health 状态。

### 3.3 出站模型与 CLI

CLI（v0.1）：

```
channel-loop init [--state-dir ~/.channel-loop]
channel-loop doctor [--channel <id>] [--json]
channel-loop run [--config <path>] [--channel <id>] [--once]
channel-loop status [--json]
channel-loop send --channel <id> --to <conversation> (--text "..." | --stdin | --file <path>)
                   [--media <image-or-file>]... [--idempotency-key <key>] [--dry-run] [--json]
channel-loop channels list
channel-loop state show --channel <id>
channel-loop logs [-f] [--lines N]
```

约定：
- `send` 默认**经由正在运行的 daemon**（本地 IPC，见 §4.4），由 daemon 串行化发送操作，避免 CLI 与 loop 同时操作同一页面/输入框（现有 `send-feishu.mjs` 直连 CDP 的竞态在新架构里消失）。daemon 未运行时：报错提示先 `run`（或 `--direct` 显式直连，用于一次性脚本）。
- 兼容现有 `[发飞书]` 约定：配置 `input.stripPrefixes: ["[发飞书]"]`（默认对 text 生效），agent 从旧工作流迁移零成本。
- 输出：人读默认；`--json` 输出稳定 schema（stdout），错误也 JSON（含 `ok:false, error.code`）；退出码 0/1/2。

---

## 4. 内核机制设计

### 4.1 Loop 驱动模型与生命周期

```ts
class LoopRunner {
  private backoffMs = 0;

  async run(signal: AbortSignal) {
    await this.adapter.init(this.ctx);
    while (!signal.aborted) {
      try {
        await this.tick();
        this.backoffMs = 0;
      } catch (err) {
        this.log.error('cycle failed', err);
        this.backoffMs = nextBackoff(this.backoffMs); // 1s→2s→4s…max 30s
        await this.alertOnce('cycle', 'degraded', err);
      }
      await sleep(jitter(this.config.pollMs ?? 25000) + this.backoffMs, signal);
    }
  }

  private async tick() {
    const health = await this.adapter.inspect();
    this.ctx.health.publish(this.adapter.id, health);
    if (health.status === 'login_lost' || health.status === 'page_changed' || health.status === 'disconnected') {
      await this.alertOnce(health.status, health.status, health.detail, health.screenshot);
      return;                       // 不抓消息，等恢复；driver 负责重连/重启 Chrome
    }
    await this.clearAlertsIfRecovered();

    for (const conv of this.config.conversations) {
      const cursor = this.state.cursors[conv.id] ?? emptyCursor();
      const res = await this.adapter.poll(conv, cursor);
      if (!cursor.baselineDone) {
        // 首次基线：只记录当前快照，不派发历史消息
        this.state.cursors[conv.id] = {
          ...cursor,
          baselineDone: true,
          baselineAt: nowIso(),
          seenIds: res.messages.map(m => m.msgId).slice(-SEEN_MAX),
          lastSeenId: last(res.messages)?.msgId,
          lastSeenTs: last(res.messages)?.ts,
        };
        this.ctx.notify('ready', `baseline ${conv.id}: ${res.messages.length} 条历史已记录`);
        continue;
      }
      // 差集 + 增量派发（按抓取顺序，逐条入队；ingress 负责落 seen 与路由）
      const unseen = res.messages.filter(m => !cursor.seenIds.includes(m.msgId));
      for (const env of unseen) {
        await this.ctx.ingress.accept(env, conv);   // 先落 state.seen 再投递
      }
      this.saveCursor(conv.id, res, unseen);
    }
    this.saveState();
    this.ctx.health.heartbeat(this.adapter.id);
  }
}
```

关键语义：
- **启动/停止**：`daemon run` 创建 pid/锁文件（`stateDir/locks/daemon.lock`）；已存在活跃进程则拒绝启动；`SIGINT/SIGTERM` 优雅关闭 adapter/driver、flush state。
- **首次基线**：与现实现一致（`initialized/baselineDone`），避免重启把历史当新消息。
- **自己消息静默**：`sender.isSelf` 只入 `seen`（记录日志），不触发路由；避免 agent 自己发的消息又触发自己。
- **告警去重/恢复**：`alertOnce(key)` 只在状态转换时通过 `notifiers` 发一次；恢复发一次 `recovered`；告警状态写 state，重启不重复轰炸。
- **心跳**：每 N 秒写 `runtime/status.json`（各 channel 的 state/health/lastTick/lastSeen/counters）；日志每 2 分钟一条 heartbeat（沿用现做法）。

### 4.2 Cursor / 去重 / 幂等

- **入站去重**：`seenIds`（有界，默认 3000）+ `key`（`channel:msgId`）。`ingress.accept()` 先查/写 seen，再投递，保证 at-least-once 场景不重复触发 agent。
- **DOM 快照窗口**：虚拟滚动只渲染最近 N 条；两次轮询间新消息超出窗口或中间被跳过属已知限制，v0.1 文档写明「单群/低活跃场景」，v0.2 评估 DOM 向上滚动补齐。Discord 网页版同样虚拟滚动（`[data-list-id="chat-messages"]`），沿用同一策略。
- **出站幂等**：
  - `idempotencyKey` 优先级：显式参数 > `reply-to:<incomingMsgId>` 约定 > 自动 `sha256(channel|conversation|norm(text)|mediaHeaders)`。
  - Outbox 记录：`{ key, hash, channel, conversation, textPreview, media[], state: 'pending'|'sending'|'sent'|'failed', msgId?, attempts, createdAt, updatedAt, lastError?, screenshot? }`。
  - 同 key 已 `sent` → 直接返回已有结果（`deduped: true`）；同 hash 在 `dedupeWindowMs`（默认 15s，与现实现一致）内已成功 → 拒绝并返回 `deduped: true`。
  - 发送前标 `sending`；成功后写 `sent` + `msgId`；崩溃恢复时发现 `sending`：先让 adapter 做「读回查找」（按文本/媒体匹配最近自身消息），命中则标 `sent` 不重发，否则标 `failed` 可重试。
  - 失败分类：`retryable`（CDP 超时/页面临时异常）自动退避重试（默认 2 次）；`nonRetryable`（未登录、找不到会话、输入校验失败、去重拒绝）不重试并告警。
- **Outbox 存储**：v0.1 存在 state JSON（保留最近 200 条）+ 可选 `outbox/<ts>-<key>.json` 审计；v0.3 评估 SQLite。

### 4.3 路由、过滤与身份映射

```ts
export interface RouteRule {
  id?: string;
  match: {
    channel?: string;            // channel id
    conversation?: string;       // 会话 id/name
    types?: MessageType[];       // 如 ["text"]
    senderIsSelf?: boolean;      // 默认 false（自身消息永不走路由）
    senderNames?: string[];
    addressedOnly?: boolean;     // 群聊只处理 @/回复（DOM 能判定时）
  };
  endpoints: string[];           // fan-out：多个 endpoint 都投递
}
export interface AgentEndpoint {
  id: string;
  kind: 'hc' | 'command' | 'file' | 'webhook';
  deliver(env: Envelope, ctx: DeliveryContext): Promise<{ ok: boolean; detail?: string }>;
}
```

- **路由按规则顺序 first-match-wins**；要扇出就在同一条规则里写多个 `endpoints`。匹配不到则丢弃（记 debug 日志）。
- **`addressed` 判定**：v0.1 飞书 CDP 只保证 `sender.isSelf` 与 `type`（「@我/回复我」的 DOM 解析放 v0.1.x，配置默认 `addressedOnly: false`，即现行为：群里所有对方消息都转发）。Discord 网页版可从 DOM/消息文本解析 `@<self>` 或配置 `addressedOnly: false` 先用全量；后续再做 reply 引用解析。
- **身份映射**（配置，不在 state）：
  - `channel`（飞书账号 A / Discord 账号 B）→ `conversations`（群/私聊/频道）→ `routes` → `endpoints`（hc 终端 t2n / t33 / t34、pi session、命令、文件）。
  - 兼容现拓扑示例：
    - 规则1 `{channel: feishu-main, conversation: swarm, types: [text]}` → `[hc-leader, hc-game, hc-personal]`
    - 规则2 `{channel: feishu-main, conversation: swarm}` → `[hc-leader]`
    - 完全复刻现有 `discussion_worker` 行为（对方文本同时转 t2n/t33/t34，非文本只转 t2n），但不再写死代码。
  - 多账号/多 profile：同平台可配多个 channel（不同 profileDir/cdpPort）；`conversation` 可按名称唯一匹配或 `nativeId` 精确指定。
- **Endpoint 契约**：
  - `hc`：`spawn(hcBin, ['send', target, formattedText])`，超时 30s，失败记日志并由 notifier 告警；`format` 模板占位符：`{channel} {conversationId} {conversationName} {sender} {ts} {text} {msgId} {receivedAt} {type}`；`maxChars` 截断（默认 6000，附说明）；`oneLine` 可选把换行变 ` ⏎ `。
  - `command`：`spawn(command, args)`，通过环境变量 `CHANNEL_LOOP_ENVELOPE`（JSON）或 stdin 传完整 Envelope，退出码 0 视为成功；给 pi/任意 agent 用。
  - `file`：追加 JSONL（测试/调试/异步消费）。`webhook`：POST JSON（v0.2）。
  - 投递超时/失败不影响其他 endpoint 与其他消息（默认顺序执行，可配并发度）。

### 4.4 进程模型、并发与 IPC

- **单进程 daemon，多 adapter 并发**：每个 channel 一个 `LoopRunner`（独立 async 循环/退避/状态文件），共享 `IngressQueue`、`Outbox`、`Logger`、`HealthRegistry`；某个 adapter 挂掉不阻塞其他。
- **每个 adapter 内部串行**：所有对浏览器/页面的操作（抓取、发送、截图）通过一个 async mutex 串行，避免 scroll/click 冲突；不同 channel 各自独立 Chrome/profile/端口可真正并行。
- **CLI ↔ daemon IPC**：daemon 在 `stateDir/runtime/daemon.json` 写 `{pid, port, token, startedAt}`（权限 0600）；监听 `127.0.0.1:<随机端口>`，仅接受 `Authorization: Bearer <token>` 的请求（`/send`、`/status`、`/health`、`/channels`）。跨平台、无需 Unix socket 权限细节；token 随机生成、daemon 退出清理。CLI `send` 读 `daemon.json` 转发；无 daemon 时可 `--direct`（或报错提示启动）。
- **锁**：`stateDir/locks/daemon.lock` 用 `O_EXCL` 创建，写 pid；启动时若 pid 存活则拒绝；退出/崩溃检测清理。
- **`--once`**：执行一轮 tick（用于 cron/测试/CI）。
- **后台服务**：v0.1 文档给出手动后台命令（`nohup`/`tmux`/`launchd` 示例）；v0.2 提供 `service install/uninstall`（macOS launchd / Linux systemd user unit / Windows Task Scheduler，参考 lark-coding-agent-bridge 的服务管理方式）。

### 4.5 状态、日志与健康检查

`stateDir`（默认 `~/.channel-loop`）：

```
~/.channel-loop/
├── config.yaml                 # 用户配置（可指向别处 --config）
├── state/
│   ├── feishu-main.json        # AdapterState（schemaVersion, cursors, outbox, alerts, stats）
│   ├── discord-main.json       # v0.2
│   └── ...
├── runtime/
│   ├── daemon.json             # pid/port/token（0600）
│   └── status.json             # 健康快照（各 channel 状态、lastTick、lastSeen、计数）
├── logs/
│   ├── daemon.log              # 人读文本
│   └── daemon.jsonl            # 结构化事件
├── media/
│   └── feishu-main/
│       ├── newmsg-<id>.png
│       ├── send-success-<ts>.png
│       ├── send-fail-<ts>.png
│       └── alert-*.png
├── profiles/
│   ├── feishu-main/chrome-profile/    # 飞书真实登录态（0700，绝不入 git）
│   └── discord-main/chrome-profile/   # Discord 真实登录态（v0.2，独立 profile）
└── locks/
    └── daemon.lock
```

- **状态 schema**：

```jsonc
{
  "schemaVersion": 1,
  "channel": "feishu-main",
  "platform": "feishu",
  "driver": "browser-cdp",
  "cursors": {
    "swarm": {
      "baselineDone": true, "baselineAt": "2026-12-20T09:50:41Z",
      "lastSeenId": "7721324303660125167", "lastSeenTs": "5:55 PM",
      "seenIds": ["..."]
    }
  },
  "outbox": [ /* 最近 200 条 */ ],
  "alerts": { "login_lost": { "active": false, "since": null } },
  "stats": { "messagesIn": 34, "sendsOk": 44, "sendsFailed": 0, "cycles": 611 },
  "updatedAt": "..."
}
```

- 写入：`tmp + fsync/rename` 原子替换；读失败自动备份损坏文件并从空状态恢复（告警）；`schemaVersion` + `migrate()`。
- **状态与配置分离**：配置（群/路由/终端）在 `config.yaml`，state 只放运行态；`channel-loop state show` 打印摘要，`state reset --baseline` 重建基线。
- **日志**：JSONL 事件字段 `{ts, level, channel, event, ...}`（`loop.start/cycle/heartbeat/new_message/self_seen/send.ok/send.fail/alert/recovered/error`）；同时写人读行；日志轮转/保留天数可配（默认保留 30 天或 20MB×5）。敏感字段脱敏（token/凭据不落日志；消息正文只记预览前 200 字，可配 `logMessageText: false` 关闭）。
- **健康检查**：`status.json` 由内核定时刷新 + `channel-loop status` 读取；`doctor` 做主动检查（Node 版本、配置校验、stateDir 权限、Chrome 路径、CDP 可达、登录态、选择器是否命中、会话是否唯一/可打开、hc 二进制/endpoint、state schema）；退出码 0/1 供脚本/监控使用。v0.2 可加 `GET /health` 到 IPC。

### 4.6 配置 schema（YAML 示例）

完整示例见 `./skeleton/config.example.yaml`，摘要：

```yaml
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
      chromePath: auto            # auto | 绝对路径 | 命令名
      profileDir: ~/.channel-loop/profiles/feishu-main/chrome-profile
      url: https://<tenant>.feishu.cn/next/messenger/
      headless: true
      autoLaunch: true
      launchArgs: ["--password-store=basic", "--use-mock-keychain", "--no-sandbox"]
      loginUrlPatterns: ["accounts.feishu.cn"]
    conversations:
      - id: swarm
        match: { name: swarm, type: group }
    screenshot: { enabled: true, onNewMessage: true, onSend: true, keepDays: 14 }
    senderNameFallback: true      # 连续消息无发送人时沿用上一位（现实现行为）

  # v0.2 示例：
  # - id: discord-main
  #   platform: discord
  #   driver: browser-cdp
  #   pollMs: 15000
  #   driverConfig:
  #     cdpPort: 9334
  #     profileDir: ~/.channel-loop/profiles/discord-main/chrome-profile
  #     url: https://discord.com/channels/@me
  #     loginUrlPatterns: ["discord.com/login"]
  #   conversations:
  #     - id: discord-general
  #       match: { nativeId: "<channelId>", type: channel }
  #       open: { via: url, url: "https://discord.com/channels/<guildId>/<channelId>" }

endpoints:
  - id: hc-leader
    kind: hc
    hcBin: ${HC_BIN:-hc}
    target: t2n
    maxChars: 6000
    oneLine: false
    format: |
      【{conversationName}群消息】群：{conversationName} | 发送人：{sender}（对方） | 时间：{ts} | 原文：{text} | msg_id={msgId} | 检测时间：{receivedAt}
  - id: hc-game
    kind: hc
    hcBin: ${HC_BIN:-hc}
    target: t33
    maxChars: 6000
  - id: hc-personal
    kind: hc
    hcBin: ${HC_BIN:-hc}
    target: t34
    maxChars: 6000

routes:
  - match: { channel: feishu-main, conversation: swarm, types: [text] }
    endpoints: [hc-leader, hc-game, hc-personal]
  - match: { channel: feishu-main, conversation: swarm }
    endpoints: [hc-leader]

notifiers:
  - kind: hc
    hcBin: ${HC_BIN:-hc}
    target: t2n
    events: [login_lost, page_changed, cdp_down, recovered, send_failed]

access:
  allowedConversations: []    # 空 = 仅配置里的 conversations
  allowedSenders: []          # 空 = 不过滤
  requireMention: false
  maxSendsPerMinute: 12

input:
  stripPrefixes: ["[发飞书]"]

security:
  redactSecrets: true
  logMessageText: true
```

校验：启动/`doctor` 时用 schema 校验（`zod` 或手写 validator）；支持 `${ENV}` / `${ENV:-default}` 插值；未知字段报错而非忽略（防拼写错误）。

### 4.7 凭据与安全

- **仓库零密钥**：`.gitignore` 排除 `chrome-profile/`、`state/`、`logs/`、`media/`、`.env`；示例配置不含真实域名/账号/频道 id（用占位符）。
- **浏览器 profile 就是登录凭据**（Cookie/本地存储）：存放在用户 `stateDir`（0700），文档明确不要提交、不要拷给不可信方；`doctor` 检查目录权限；截图会包含聊天内容，仅本地保存、默认保留 14 天。
- **访问控制默认收紧**：只监听配置里显式列出的会话；可选发送人白名单、`requireMention`、每分钟发送上限；默认**不自动回复**（只推给 agent，发送需显式 CLI/指令）。
- **日志脱敏**：不打印 cookie/凭据/完整配置；消息正文预览长度可配。
- **免责声明**（`DISCLAIMER.md` + README 简洁提示）：
  - 本工具通过浏览器自动化操作用户自己登录的账号，非平台官方接口；请自行评估账号使用场景。
  - **Discord 网页自动化与 self-bot 等效，存在违反 Discord ToS 与封号风险；用户已知悉并决定接受此方案**（仅作事实提示，不作合规说教；项目不提供 bot 替代路线）。

---

## 5. 飞书 adapter 设计（v0.1，第一个实现）

### 5.1 模块划分（复用现有代码）

| 现有 | 新模块 | 说明 |
|---|---|---|
| `lib-cdp.mjs` | `src/drivers/cdp/client.ts` | 通用 CDP 客户端：WebSocket 连接、`send/evaluate/screenshot/clickAt/clickSelector/pressKey/insertText/fileInput/wait/on/close`；去掉 `messenger` 命名 |
| `start-chrome.sh` | `src/drivers/cdp/chrome.ts` | `ensureRunning()`：探测端口 → 查找 Chrome（配置 > env > 常见路径 > Chrome for Testing）→ spawn detached 持久 profile → 轮询就绪；跨平台参数（mac `--use-mock-keychain`、linux `--no-sandbox` 等按平台合并）；不再写死路径/UA |
| `lib-feishu.mjs` 选择器 | `src/adapters/feishu-cdp/selectors.ts` | 集中所有 CSS 选择器与文案（含中英文 locale 数组），`doctor` 可自检，支持配置覆盖 |
| `lib-feishu.mjs` 页面操作 | `src/adapters/feishu-cdp/page.ts` | `pageInfo()`、`ensureConversation()`（由 `ensureSwarm` 改为按配置匹配）、`scrollToBottom()`、输入框状态/清空/插入/校验/点击发送/读回 |
| `lib-feishu.mjs` `extractMessages` | `src/adapters/feishu-cdp/parse.ts` | `extractMessages()`（页面内脚本）+ `normalizeMessages()`（纯函数可单测：发送人回退、类型识别、跳过系统消息、去重） |
| `feishu-loop.mjs` loop 机制 | `src/core/loop-runner.ts` | 基线/差集/心跳/告警/重连；不再含 hc/discussion/notes |
| `feishu-loop.mjs` 业务段 | 配置 `routes`/`notifiers` | 群名、终端名、汇报文案、discussion 转发 → 配置 |
| `send-feishu.mjs` | `src/adapters/feishu-cdp/send.ts` + `src/core/outbox.ts` + `src/cli/send.ts` | 发送管线通用化；飞书实现只保留页面操作细节 |
| 图片 CDP 流程（手工） | `src/adapters/feishu-cdp/media.ts` | `sendMedia()`：`+` → Image & Video（locale 匹配）→ `Page.setInterceptFileChooserDialog` + `DOM.setFileInputFiles` → 确认弹窗 Send → 读回图片消息 |
| `state` JSON | `src/core/state-store.ts` | `schemaVersion` + 原子写 + 迁移；把 `discussion_worker/im_discussion` 等业务字段移出 |
| `notes` 更新 | 可选 hooks/notifier（非 core） | 现行为（刷新 `LAST_SEEN` 区块）可写 `file`/`template` hook，v0.1 不内置 |
| `hcSend/hcSendTo` | `src/endpoints/hc.ts` | 通用 hc endpoint |

### 5.2 飞书页面适配要点

- **登录检测**：URL 命中 `loginUrlPatterns`（`accounts.feishu.cn`）或 `selectors.loginForm` 命中（`.switch-login-mode-box` / `input[type="tel"]`）→ `HealthReport{status:'login_lost'}`；截图 `alert-login-lost.png`；不尝试自动登录（验证码需人工），profile 持久化让重登一次后长期有效。
- **页面异常**：`hasFeed === 0 && hasEditor === false` → 尝试 `Page.navigate(url)` 再查；仍异常 → `page_changed` 告警 + 截图。
- **会话定位**：`match.name` 在 feed 卡片中按标题精确匹配，必须唯一；点击后验证 `chatName`/placeholder 匹配；支持 `match.nativeId` 或 `open.url` 作为备选。找不到/多候选 → `page_changed` 告警并附候选列表。
- **抓取**：滚到底 → 等 350ms → 提取 `.messageItem-wrapper[data-id]` 列表；空则重试一次；归一化为 `Envelope[]`；`sender.isSelf` 标记 `message-self`。
- **发送确认**：沿用现实现（校验输入框 → 点击 send → 轮询新自身消息 → Enter 兜底 → 成功后截图/失败截图）；`SendResult.msgId` 取读回的新消息 `data-id`。
- **媒体**：入站仅记录 `type`（`img-message` 等）与空 `text`；图片/文件下载列 v0.2；出站图片走上述 CDP 文件选择器流程（已验证路径），文件/多图 v0.1.x。
- **多会话**：v0.1 支持配置多个 conversations（顺序轮询、切换前重置状态），文档注明"单群场景最稳"；v0.2 再评估多标签页并行。

### 5.3 兼容旧桥的迁移路径（不打断在用的 `feishu-login`）

**默认建议：先独立 profile 并行验证，验收后再切。**
1. 新项目独立目录开发与测试，**不动** `~/herdr-worker/feishu-login` 任何文件/state/profile。
2. 用新 daemon + **新建/复制的独立 profile**（新 stateDir）对着测试群验证 v0.1 全部验收项。
3. 并行验证通过后，可选「影子运行」：新 daemon 用独立 stateDir/profile 监听同群（只读不抢发送，或发送错开）观察 24–72h；确认无漏无重后，再停旧 `feishu-loop.mjs`/`send-feishu.mjs`，用新 CLI 接管；旧 `chrome-profile` 可复制到 `stateDir/profiles/feishu-main/chrome-profile`（保留原文件备份）。
4. 旧 `im-discussion-log.md`/notes 等业务文件不迁移，仍归原工作目录。

---

## 6. Discord adapter 设计（v0.2，第二个实现，仅浏览器 CDP）

### 6.1 定位与复用

- 与飞书共用 **同一套 `BrowserCdpDriver`**（chrome.ts/client.ts 零改动或仅加少量通用方法）与 **同一套 LoopRunner/Outbox/StateStore/Endpoint**。
- Discord adapter 只实现网页版聊天 UI 的适配层：
  - `src/adapters/discord-cdp/selectors.ts`：选择器表 + 配置覆盖 + locale 文案。
  - `src/adapters/discord-cdp/page.ts`：打开频道、登录检测、虚拟列表滚动、composer（Slate）聚焦/输入/发送、上下文（当前频道）确认。
  - `src/adapters/discord-cdp/parse.ts`：消息列表抓取与归一化（自带发送人回退、时间 ISO、编辑标记、系统消息过滤、自己消息识别）。
  - `src/adapters/discord-cdp/send.ts` / `media.ts`：文本发送读回；图片/文件通过隐藏 file input 注入。
- **不做**：bot token、Discord Gateway、slash command 注册、selfbot API。全部操作发生在已登录的 Discord 网页版上。

### 6.2 页面结构与候选选择器（来自 `Giathinh1234/bty` 代码，**未实测，v0.2 第一件事是验证**）

| 目标 | 候选选择器 / 方法 | 备注 |
|---|---|---|
| 登录检测 | URL 命中 `discord.com/login` / `discord.com/login?redirect_to=...` 或页面出现登录表单；`inspect()` 返回 `login_lost` 并截图 | 具体 login DOM 待实测；也处理验证码/人工确认页面（`page_changed` 或 `login_lost` 告警） |
| 打开会话 | 直接 `Page.navigate("https://discord.com/channels/<guildId>/<channelId>")`（或 DM 的 `https://discord.com/channels/@me/<channelId>`）；配置 `open.url` 优先 | 比点 server/频道列表稳；`conversations[].match.nativeId` = channel id |
| 当前频道确认 | `document.title` 形如 `(935) Discord | #general | My Guild` 或 header `aria-label`；`conversationContext()` 校验打开成功 | class 名会随版本变，优先 `aria-*`/title |
| 消息列表容器 | `[data-list-id="chat-messages"]`（列表）；滚动容器为向上最近 `overflow-y: auto/scroll` 祖先 | 来自 bty `DISCORD_HARVEST_JS`/`DISCORD_SCROLLER_JS` |
| 消息项 | `li[id^="chat-messages-"]`；`li.id` 去掉 `chat-messages-` 前缀得到 `<channelId>-<messageId>`（需确认 id 是否带 channelId 前缀） | 消息 id 用于 `seenIds` 去重；`msgId` 优先取最终 `<messageId>` 或整体 id（实现时以稳定性为准） |
| 发送人 | `[id^="message-username-"] [data-text]`（取 `data-text` 属性）；连续消息无用户名元素时沿用上一个发送人（同飞书） | 自己消息识别：对比自身账号名/头像标记，或 `li` 结构/aria 属性；需实测，必要时通过账号设置中的显示名配置 `selfName` |
| 时间 | `time[datetime]` 属性（ISO） | 比飞书展示时间更可靠 |
| 内容 | `[id^="message-content-"]`；清理：移除 `[class*="hiddenVisually"]`/`[class*="visuallyHidden"]`、`button`/`[class*="copyButton"]`/code block 内 `[role="button"]`；`img[alt]` 自定义 emoji 用 `:alt:` 替换后取 innerText | bty 的 `clean()` 方法；emoji/贴图/附件文本做降级 |
| 自己消息 | 通过 DOM 的自身标记/发送人名称/头像元素判断 | 待实测；失败时退化为「发送后读回同内容且发送人匹配」 |
| 系统消息/卡片 | 无 `[id^="message-content-"]` 的 `li`（如加入服务器/置顶通知）→ `type: 'system'` 跳过；embed/附件 → `type: 'card'/'image'` 保留文本或空 | 同飞书启发式 |
| Composer 定位 | `form div[contenteditable="true"][role="textbox"]` / `div[contenteditable="true"][data-slate-editor="true"]` / `form[aria-label="Send Message"] div[contenteditable="true"]`（可见性过滤，排除 `nav`/`[role="navigation"]`） | bty `DISCORD_FOCUS_JS` |
| 输入文本 | `Emulation.setFocusEmulationEnabled` + 点击 editor + `Input.insertText`（Slate 对真实输入/受信按键有要求；清空时 `Meta+A` 合成事件不一定有效，需真实按键或 `Input.dispatchKeyEvent`） | bty 已采用的做法；也可先读 composer 文本（需去掉 `[data-slate-placeholder]`）校验 |
| 发送 | `Input.dispatchKeyEvent` Enter（`keyDown`/`keyUp`）或点发送按钮（无按钮时依赖 Enter）；发送后在消息列表读回新自身消息（文本匹配）→ 成功 | Discord Web 默认 Enter 发送、Shift+Enter 换行；发送后读回逻辑与飞书 `waitForSent` 同构 |
| 媒体发送 | 找 `input[type="file"]`（Discord Web 有隐藏上传 input 或附件按钮触发）；用 `DOM.setFileInputFiles` 注入；等待预览/上传完成再 Enter/点击发送；读回新消息 | **未实测**，列 v0.2 调研/实现重点；选择器/上传弹窗需真机验证 |
| 历史/向上滚动 | 对 `[data-list-id="chat-messages"]` 的滚动祖先向上滚，等待渲染后再次 harvest；虚拟滚动只看到已渲染项 | v0.2 先只抓底部窗口（与飞书 v0.1 一致），历史补拉后置 |

**实现纪律**：
- 选择器集中在 `selectors.ts` 并允许配置覆盖（Discord 改版频繁）；优先用 `id`/`aria-*`/`data-*`/`time` 等语义属性，少依赖哈希 class（bty 里用到的 `[class*="hiddenVisually"]` 等只做兜底）。
- DOM 解析拆为「页面内 JS 抓取片段 + 纯函数 normalize」，用保存的脱敏 HTML/JSON fixtures 单测（tests/fixtures/discord-dom/）。
- `doctor` 对 Discord 输出选择器命中报告，改版后一眼定位。
- **风险如实提示**：Discord 网页自动化与 self-bot 等效，可能违反 ToS 并导致封号；用户已决定接受，README/DISCLAIMER 用一句事实性提示（不劝阻、不提供 bot 替代），建议个人自备测试账号/profile 隔离。

### 6.3 Discord 与飞书的差异处理

| 差异 | 处理 |
|---|---|
| 消息 id 为 snowflake（`li#chat-messages-...`）且页面 URL 直达频道 | `conversation.id` 默认配置名，`nativeId` 为 channel id，`open.url` 直达；`msgId` 取 DOM 消息 id |
| 时间有 `<time datetime>` | `Envelope.ts` 用 ISO 字符串；展示时保持原样 |
| 消息编辑/删除 | 页面不提供可靠 delta，依赖 `seenIds` 去重（编辑后同一 msgId 不会再推）；`edit/delete` capability 先 `false` |
| 线程（threads） | 网页版线程有独立 URL/面板，v0.2 先不做，capability 为 `false`；需要时后续作为独立 conversation 打开 URL |
| 私聊（DM） | `https://discord.com/channels/@me/<channelId>`，`conversation.type = 'dm'`；`addressed` 恒为 true |
| 自己消息识别 | 待实测：DOM 自身标记/头像/显示名；配置 `selfName` 兜底；若失败，发送读回用「新出现 + 文本匹配」 |
| 附件/图片入站 | v0.2 先记录消息文本与 `type`，附件 URL 暂不下载；`mediaIn: false` 直到实现 |

### 6.4 配置示例（v0.2）

```yaml
channels:
  - id: discord-main
    platform: discord
    driver: browser-cdp
    pollMs: 15000
    driverConfig:
      cdpPort: 9334
      chromePath: auto
      profileDir: ~/.channel-loop/profiles/discord-main/chrome-profile
      url: https://discord.com/channels/@me
      headless: true
      autoLaunch: true
      loginUrlPatterns: ["discord.com/login"]
      selfName: "<your discord display name>"
    conversations:
      - id: discord-general
        match: { nativeId: "<channelId>", type: group }
        open: { via: url, url: "https://discord.com/channels/<guildId>/<channelId>" }
```

---

## 7. 与 hc / pi / 其他 agent 的接入契约

### 7.1 入站（IM → agent）

- **hc endpoint**（v0.1）：`hc send <target> <formatted text>`；模板可配（默认沿用现格式，保证旧工作流/agent 提示词兼容）；长文本按 `maxChars` 截断并附说明。
- **command endpoint**（v0.1）：`spawn(cmd, args)`，通过环境变量 `CHANNEL_LOOP_ENVELOPE`（JSON 字符串）或 stdin JSON 传完整 Envelope，退出码 0 视为投递成功——任何 agent 运行时（pi、shell agent、自定义脚本）都可用，无需改内核。
- **file endpoint**（v0.1，测试/异步）：追加 JSONL。
- **pi**：v0.1 先用 `command` 模板接（如 `pi run --session ... --prompt ...`），v0.3 视需要做一等 `pi` endpoint。
- 投递语义：at-least-once + 入站去重；endpoint 超时（默认 30s）失败记日志/告警，不阻塞其他 endpoint 与其他消息。

### 7.2 出站（agent → IM）

- `channel-loop send --channel feishu-main --to swarm --text "..." [--media img.png] [--idempotency-key <id>] --json`
  - stdout JSON：`{ok:true, channel, conversation, msgId, ts, screenshot, deduped, attempts}` 或 `{ok:false, error:{code,message,retryable}}`；退出码 0/1。
  - 幂等建议：`--idempotency-key reply:<触发消息 msgId>`，同一触发消息最多发一条回复；不传则自动按内容 hash + 15s 窗口去重。
  - `--file -` / `--stdin` 读正文；`[发飞书]` 前缀自动剥离（可配）。
- **SKILL.md**（`examples/skills/channel-loop/SKILL.md` 模板）：教 agent 何时该回（被明确要求/被 @/私聊）、何时别刷屏、单条长度、引用原消息、用 idempotency-key、失败重试策略、如何只发文本/图片。
- **hc 终端约定**：旧工作流里的 `[发飞书]` 指令由 agent/hc 侧继续使用，调用新 CLI 即可；内核不解析 agent 回复文本。

### 7.3 外部 adapter / endpoint 插件

- 内置注册表 + 外部包约定：npm 包 `channel-loop-adapter-<name>` / `channel-loop-endpoint-<name>`，default export 工厂函数；配置写 `platform: "<name>"` 或 `endpoint.kind: "pkg:<name>"`。v0.1 先只支持内置（`src/adapters`、`src/endpoints`），v0.2 加动态加载（`ADAPTER_API_VERSION=1`，只做加法）。新渠道 adapter 必须是 browser-cdp DOM 适配（不引入 bot 传输）。

---

## 8. 仓库落地计划

### 8.1 仓库定位与元信息（默认建议）

- **仓库名**：`channel-loop`
- **License**：**MIT**（与主流开源工具生态一致，最利于采用；`LICENSE` 文件实际存在）。`DISCLAIMER.md` 单独写浏览器自动化/账号/ToS 风险提示，不额外加限制条款。
- **语言/运行时**：**TypeScript 5 + ESM + Node ≥22**（原生 `fetch`/`WebSocket`/`node:test`；与现有 `.mjs` 同语言、跨平台；不强制 Bun，Bun 可跑）。
- **依赖策略**：runtime deps 仅 `yaml` + `zod`（配置解析与 schema 校验）；**不引入任何 bot SDK**（无 discord.js/lark SDK）；不依赖 Puppeteer/Playwright（沿用现有手写 CDP 客户端）。devDeps：`typescript`、`tsup`、`vitest`、`@types/node`、`biome`。
- **为什么不是 Go/Python**：现有 CDP 客户端与脚本是 JavaScript；Node ≥22 全局 WebSocket 足够；TS 类型对 adapter 作者友好；npm/npx 分发对 agent 用户最顺手。未来需要单文件可用 `bun build --compile`，不改接口。

### 8.2 目录结构（单包，v0.1 不做 monorepo）

```
channel-loop/
├── package.json                 # type: module; bin: { "channel-loop": "dist/cli.js" }; engines.node >=22
├── tsconfig.json
├── tsup.config.ts
├── biome.json
├── LICENSE                      # MIT
├── README.md                    # 英文（主）
├── README.zh-CN.md              # 中文
├── CONTRIBUTING.md              # 开发/写 adapter/提交规范
├── SECURITY.md                  # 漏洞与凭据处理
├── DISCLAIMER.md                # 浏览器自动化/账号/ToS 风险提示（简洁事实）
├── CHANGELOG.md
├── docs/
│   ├── architecture.md          # 本文精简版 + 图
│   ├── adapters.md              # 如何写 browser-cdp 渠道适配层 / 契约测试
│   ├── configuration.md         # 配置字段参考
│   ├── cli.md                   # 命令参考
│   ├── agents.md                # hc/pi/CLI 接入契约 + 示例
│   ├── testing.md               # 自动化测试 + 真机 e2e 清单
│   ├── migration-from-feishu-login.md
│   └── roadmap.md
├── config/
│   ├── feishu-cdp.example.yaml
│   ├── feishu-cdp-hc.example.yaml
│   └── discord-cdp.example.yaml        # v0.2
├── src/
│   ├── cli/
│   │   ├── index.ts
│   │   └── commands/{init,run,doctor,status,send,channels,state,logs}.ts
│   ├── core/
│   │   ├── types.ts             # Envelope/ChannelAdapter/BrowserCdpDriver/Endpoint/Config 类型
│   │   ├── config.ts            # 加载+yaml+env 插值+校验
│   │   ├── daemon.ts            # 进程编排、锁、IPC server、信号
│   │   ├── loop-runner.ts       # 轮询驱动、基线、退避、告警恢复
│   │   ├── ingress.ts           # 入队、seen 去重、路由派发
│   │   ├── router.ts            # 规则匹配
│   │   ├── outbox.ts            # 幂等/状态机/重试/崩溃恢复
│   │   ├── state-store.ts       # schema/原子写/迁移
│   │   ├── health.ts            # HealthRegistry + status.json
│   │   ├── notifier.ts          # 告警分发
│   │   ├── logger.ts            # JSONL + 人读 + 脱敏 + 轮转
│   │   ├── ipc.ts               # localhost HTTP + bearer token
│   │   ├── lock.ts
│   │   └── util/{sleep,backoff,hash,template}.ts
│   ├── drivers/cdp/{client.ts,chrome.ts}   # 通用 BrowserCdpDriver
│   ├── adapters/
│   │   ├── feishu-cdp/{adapter.ts,page.ts,selectors.ts,parse.ts,send.ts,media.ts}
│   │   └── discord-cdp/{adapter.ts,page.ts,selectors.ts,parse.ts,send.ts,media.ts}  # v0.2
│   ├── endpoints/{hc.ts,command.ts,file.ts,webhook.ts}  # webhook v0.2
│   └── registry.ts
├── tests/
│   ├── core/{loop-runner,ingress,outbox,state-store,router,config,ipc}.test.ts
│   ├── contract/adapter-contract.ts       # 通用 adapter 契约测试套件
│   ├── adapters/feishu-cdp/{parse,send,selectors}.test.ts
│   ├── adapters/discord-cdp/{parse,selectors}.test.ts          # v0.2
│   ├── fixtures/feishu-dom/{text,self-card,consecutive,card,system,empty}.json
│   ├── fixtures/discord-dom/{...}.json                          # v0.2
│   └── e2e/mock-cdp.test.ts
├── examples/
│   ├── skills/channel-loop/SKILL.md
│   └── hc-format.md
└── .github/workflows/ci.yml
```

### 8.3 README 结构

1. 标题 + 一句话 + badges（CI / npm / Node ≥22 / MIT）
2. 这是什么（一图：真实登录账号的浏览器/CDP ↔ channel-loop ↔ hc/pi/CLI）
3. 为什么做（只做浏览器 + 真实登录态：免申请、免审核、真实账号；不搞 bot）
4. Features（轮询 loop、基线/去重、幂等发送、读回执、图片、告警、截图审计、多 adapter、配置化路由）
5. Quick Start（安装 → `init` → 登录飞书 profile → 配 `config.yaml` → `doctor` → `run` → `send`）
6. Supported channels 表（Feishu browser-cdp ✅ v0.1；Discord browser-cdp v0.2 计划；其他网页 IM 社区适配）
7. 配置参考（链接）+ 完整示例
8. 接 agent（hc/pi/command/CLI/SKILL）
9. CLI 参考
10. 架构与工作原理（链接）
11. Security & Disclaimer（profile/凭据/日志脱敏；浏览器自动化与 Discord ToS/封号风险一句提示）
12. Non-goals（明确不做 bot token / 官方 API / lark-cli / OAuth / selfbot token）
13. Roadmap
14. Contributing / Development / Testing
15. License（MIT）

### 8.4 测试策略

| 层级 | 内容 | 工具 |
|---|---|---|
| 单元 | 配置解析/校验/env 插值、路由匹配、模板渲染/截断、hash/幂等键、游标差集/基线/有界 seen、outbox 状态机（成功/去重/失败重试/崩溃恢复）、状态原子写/损坏恢复/迁移、退避与告警去重 | Vitest + fake timers |
| 内核集成 | `FakeAdapter` + fake CDP page 跑完整 daemon tick：基线→新消息→自身静默→路由扇出→告警→恢复→重启续跑不重不漏；IPC `/send` 幂等/并发串行 | Vitest |
| Adapter 契约 | `defineAdapterContractTests()`：capabilities 诚实、poll 幂等/可重复调用、send 成功返回 msgId、失败结构化 retryable、close 释放资源；Feishu/Discord/Fake 共用 | Vitest |
| 飞书 DOM 解析 | 脱敏 DOM/抽取 JSON fixtures（文本、自己、连续消息发送人回退、卡片、系统消息、空列表、虚拟滚动窗口）；`normalizeMessages()` 纯函数断言；`selectors.ts` 键完整性测试 | Vitest |
| Discord DOM 解析 | v0.2：保存脱敏 fixtures（消息列表含连续消息/自己/系统/emoji/附件、composer、频道标题），测试 `normalizeMessages()`、`self` 判定、时间解析、滚动抓取纯函数；选择器命中自检 | Vitest |
| CDP driver | mock WebSocket/fetch 测 CDP 请求-响应/超时/关闭清理；Chrome 启动参数生成/路径探测单测；可选本机 Chrome headless + 本地测试页集成（无 Chrome 自动 skip） | Vitest |
| 真机 e2e（手动清单） | 用测试群/测试 profile/测试 Discord 账号走验收：登录检测、基线、新消息、自己静默、文本发送读回、图片发送、重启续跑、掉登录告警、找不到会话告警、并发发送串行 | 手动 + 截图留档 |
| CI | GitHub Actions：ubuntu-latest + macos-latest，Node 22/24：`typecheck` → `lint` → `test` → `build`；不打真实 IM | GitHub Actions |

### 8.5 发布 / 安装方式

- **npm（主）**：`npm i -g channel-loop` 或 `npx channel-loop ...`；`package.json` 配 `files`、`bin`、`engines`；`npm pack --dry-run` 检查。
- **GitHub Releases**：tag `v0.1.0` 触发 CI 构建 + tarball；暂不做 cross-compile 单二进制（未来可 `bun build --compile`）。
- **Homebrew / install.sh**（v0.2）：`install.sh` 检查 Node ≥22 并 `npm i -g`；Homebrew tap 后置。
- **Docker**（v0.3）：`node:22-bookworm` + Chromium（`--no-sandbox` 已在默认参数考虑），挂载 `~/.channel-loop`（config/state/profiles，含飞书/Discord 登录态）；文档写明镜像较大且需持久化 profile。
- **版本策略**：0.x 语义化；`schemaVersion` 与 `ADAPTER_API_VERSION` 独立演进、只加不破坏；配置字段变更写 `CHANGELOG.md` + 迁移说明。

### 8.6 MVP Roadmap 与验收

#### v0.1.0 — 飞书 + 通用内核（建议 3–5 天，1 人可完成；不含 Discord 实现）

范围：
- 内核：Envelope、ChannelAdapter/Driver/Endpoint 接口、LoopRunner、Ingress/Router、StateStore（schema v1）、Outbox（幂等/去重/读回/失败分类）、Logger、Health、Notifier、IPC、Lock、配置加载校验。
- `BrowserCdpDriver`（通用 CDP 客户端 + Chrome 自动启动/探测/持久 profile）。
- `feishu-cdp` adapter：登录/页面/群检测、滚动抓取、文本解析、基线/去重、自己静默、文本发送（含输入校验/读回/Enter 兜底）、**图片发送**（现有已验证的 CDP 文件选择器流程封装）、告警截图、心跳。
- endpoints：`hc`、`command`、`file`；notifiers：`hc` + stdout。
- CLI：`init`、`run`、`doctor`、`status`、`send`、`channels list`、`state show`、`logs`。
- 文档：README（中英）、DISCLAIMER、SECURITY、CONTRIBUTING、config examples、`migration-from-feishu-login.md`、SKILL.md 模板、Non-goals。
- 测试：单元 + FakeAdapter 内核集成 + adapter 契约测试 + 飞书 DOM fixture + CI。

**v0.1 验收（全部可测）**：
1. `npm i -g channel-loop && channel-loop init` 生成 `stateDir` 与示例配置；全新机器按 README 能在 10 分钟内跑起来（需自备已登录飞书 profile 或按文档登录一次）。
2. 只改 `config.yaml`（不改源码）就能：换监听群、换目标 hc 终端、增减路由、改汇报模板；`channel-loop doctor` 能看到配置路径与各项检查结果。
3. 首次运行记基线，不把历史消息推给 agent；重启后（保留 state）不重复推已见消息、不丢新消息（用测试群脚本发 N 条验证）。
4. 自己账号发出的消息只入 seen，不触发路由/不循环。
5. 收到对方文本 → 按路由推给配置的 hc 终端（格式与现桥兼容），时间 < pollMs + 5s。
6. `channel-loop send --text` 发送成功时返回真实 `msgId` + 截图；15s 内同内容重复发送被去重（返回 `deduped:true`，DOM 无重复）；发送失败返回结构化错误、非零退出码、触发 notifier。
7. `--idempotency-key` 相同 key 重复调用只发一条。
8. 图片发送：通过 `channel-loop send --to <conv> --media test.png` 在测试群发出图片并读回确认（沿用已验证的 CDP attach/文件选择器路径）。
9. 掉登录（mock 页面/真实过期）→ 状态 `login_lost` + 一次性告警 + 截图；恢复后发 `recovered`；找不到/多候选群 → `page_changed` 告警。重启 loop 不重复轰炸告警。
10. daemon 退出/崩溃后重启：锁正确释放/检测；`status.json` 反映真实状态；`send` 在 daemon 未运行时给出明确错误（或 `--direct` 可用）。
11. `npm test` 全绿（含 FakeAdapter 集成与 fixtures）；CI 在 ubuntu + macos Node 22 通过；`npm run build` 产出 CLI 可执行。
12. 连续运行 24h（测试群+真实群观察）stderr 无未捕获异常；日志/截图/state 体积受控（裁剪生效）。

#### v0.1.x — 稳定性补强（1 周内）
- 多会话轮询健壮性（切换/重名/虚拟滚动）、入站 `@/reply` 识别（飞书 DOM）、outbox 自动重试 + 崩溃读回恢复、`service install`（launchd/systemd）、notes hook、`doctor --fix` 提示。

#### v0.2.0 — Discord（浏览器 CDP）+ 插件加载（1–2 周）
- `discord-cdp` adapter：复用 `BrowserCdpDriver`，实现 `selectors/parse/send/media`；文本收发、读回确认、图片/文件发送、DM/服务器频道（URL 直达）；验证并固化真实 DOM 选择器与 fixtures；`self` 判定与连续消息发送人回退。
- 多 profile/多 Chrome 并行（feishu-main + discord-main 同时运行，独立端口/目录/state）。
- 外部 adapter/endpoint 插件加载（`channel-loop-adapter-*`，`ADAPTER_API_VERSION`）。
- health HTTP endpoint、webhook endpoint、`service` 完善、`install.sh`、Dockerfile 预览；`discord-cdp.example.yaml` + README 风险提示。

#### v0.3.0 — 深度能力
- 入站媒体/文件下载（飞书 CDP / Discord）、飞书卡片/线程、Discord 线程/附件、`pi` endpoint、SQLite state、配置热重载、Docker/brew、可观测性（可选 metrics）。

### 8.7 非目标（明确不做）

- ❌ 不接 bot token、不建 bot 应用、不做官方 bot gateway（Discord Gateway / 飞书官方 bot）。
- ❌ 不引入 `discord.js`、lark SDK、`lark-cli`、OAuth user token、selfbot/user-token 直连 API。
- ❌ 不做自有 IM 客户端/聊天服务器、不做多租户 SaaS。
- ✅ 只做：浏览器 + 真实登录账号 + CDP 驱动的通用 loop 渠道器；每个渠道一个 DOM 适配层。

---

## 9. 风险清单与缓解

| 风险 | 概率/影响 | 缓解 |
|---|---|---|
| 平台 DOM 改版导致选择器失效（飞书/ Discord 网页版） | 中/高（浏览器路线固有） | 选择器集中 `selectors.ts` + 配置覆盖 + `doctor` 自检 + DOM fixtures 回归 + 告警截图 + 快速发版；adapter 版本化；优先语义属性（id/aria/data）而非哈希类名 |
| 登录态过期（飞书短信 / Discord 登录验证） | 中/中 | 持久 profile + `login_lost` 告警 + 重登文档；可配置 profile 备份指引；不尝试绕过验证码 |
| Discord 账号 ToS/封号风险（网页自动化） | 中/高 | 用户已知悉并接受；README/DISCLAIMER 一句事实提示；建议使用个人测试账号与独立 profile；控制发送频率（`maxSendsPerMinute`）；不实现高频群发/自动化加好友等滥用功能 |
| 发送重复/竞态（CLI 与 loop 同时操作页面） | 中/高 | daemon 独占 CDP + adapter 内串行锁 + outbox 幂等键 + 发送中读回；CLI 经 IPC |
| CLI 崩溃/发送中断导致状态不一致 | 中/中 | `sending` 状态 + 重启读回核对；原子写；失败分类重试 |
| 登录 profile/聊天截图泄漏 | 中/高 | stateDir 0700、.gitignore、日志脱敏、截图保留期、README 安全指引、`SECURITY.md` |
| Chrome 路径/平台差异 | 高/低 | `chromePath: auto` 多平台探测 + 文档 + `doctor` 明确报错；Docker 镜像固定 Chromium |
| 有界 seen / 虚拟滚动漏消息（飞书与 Discord 同理） | 中/中 | 文档写明单会话低活跃假设；v0.2 评估向上滚动/窗口扩大；state 保留 3000 条；Discord 时间戳辅助人工核对 |
| 维护成本/竞品已很卷 | 中/中 | 差异化明确（只做浏览器真实登录态 + 通用内核）；范围只做渠道层，不做 agent 运行时；契约测试 + fixtures 降低贡献门槛 |
| License 合规 | 低/低 | 全部自写代码（现有桥自研、bty 仅参考候选选择器思路且为 MIT）；项目 MIT；不复制 AGPL 代码 |

---

## 10. 待拍板项的默认建议

以下按用户最新拍板给出默认方案，若用户无异议即按此推进：

1. **仓库名/归属/License**：`channel-loop`；MIT；GitHub 归属待 leader 提供账号/组织名（不建远端、不 push，直到明确授权）。
2. **v0.1 范围**：`通用内核 + BrowserCdpDriver + feishu-cdp（文本收、文本发、图片发、登录/页面告警、基线/去重、重启续跑）+ hc/command/file endpoint + CLI + 测试/文档`；Discord 放 v0.2（只做 `discord-cdp`，先验证 DOM 再实现）。
3. **迁移策略**：先独立 stateDir + 独立/复制的 chrome profile 对测试群并行验证 v0.1 验收，再影子运行 24–72h，确认无漏无重后才切停旧 `feishu-login` 桥；旧 profile 保留备份。
4. **Discord 优先级与范围**：v0.2 实现 `discord-cdp`（浏览器登录真人账号 + CDP），不接 bot、不做 bot 应用/gateway；DOM 选择器、自己消息识别、图片/文件上传作为 v0.2 首批实测项，文档标注未实测风险。
5. **默认实现节奏**：先搭仓库骨架 + 内核 + 测试（`FakeAdapter`），再迁飞书 DOM 适配层，最后补图片发送与真机验收（本次任务范围不含建远端/push/完整实现）。
