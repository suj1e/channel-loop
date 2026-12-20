# loop 渠道器（channel-loop）调研报告

- 日期：2026-12-20
- 工作目录：`~/herdr-worker/channel-loop`（相对 home 的本地工作目录）
- 方法：只读阅读 `~/herdr-worker/feishu-login` 现有桥实现与笔记；GitHub REST API 抓取仓库元数据/README（原始 JSON/README 存在 `./data/`）；未安装/登录/发送任何消息，未改动 `feishu-login` 与 leader 目录。
- 方向澄清（按 leader t2n 转达的用户最终拍板）：用户认可现有「loop + 浏览器/CDP + 真实登录态」这套做法（免申请机器人/免审核、能收发文本+图片、跑在真实账号上），目标是把它**落地成可开源仓库并做扩展化设计**（先飞书，后 Discord）。**所有 adapter 默认且只走浏览器 + 真实登录态（browser-cdp 驱动）：Feishu 用现有 CDP 桥方案；Discord 同样用浏览器登录真人账号 + CDP 操控——不接 bot token、不建 bot 应用、不做官方 bot gateway/官方 API 路线**（bot/官方 API 仅作为「明确不采用」的背景说明）。

---

## 1. 结论摘要

1. **值得做，而且有明确空位。** 开源 AGENT↔IM 桥已经非常卷（cc-connect 16.7k★、lark-coding-agent-bridge 2.9k★、botmux 2.5k★），但它们几乎全部走**官方 bot token + 事件流/WebSocket**，需要建应用、配权限、拉机器人进群，机器人在群里是显眼的 bot 身份。**「浏览器/CDP + 真实登录态 + 轮询 loop」这条路线在开源里几乎没有成熟项目**（GitHub 搜索只找到零散 ≤50★ 小项目/桌面 CDP 控制，不是同类通用渠道器）。现有 `feishu-login` 已经把这套跑通了 3 天（44 次成功发送、0 次发送失败、34 条新消息捕获，见 §2.6），把它抽象成「通用 loop 渠道器」是一个真实、可复用的开源产品定位。
2. **现有桥可以高比例复用，核心是把「机制」和「业务」拆开。** `lib-cdp.mjs`（无依赖 CDP 客户端）几乎可以原样成为通用 driver；`lib-feishu.mjs` 拆成「飞书页面适配（选择器/页面操作）」；`feishu-loop.mjs` 的轮询/基线/去重/心跳/告警/重连提升为通用 `LoopRunner`；`send-feishu.mjs` 的校验/去重/发送确认/outbox 提升为通用 `send` 管线 + 飞书发送实现；`hc` 唤醒、`discussion_worker` 转发、汇报文案、群名、终端名全部下沉为**配置/路由/endpoint 插件**（见 design.md §8 映射表）。
3. **仓库形态建议：单包 TypeScript（ESM）+ Node ≥22（原生 fetch/WebSocket/node:test），core 仅轻量依赖 `yaml`/`zod`（无 Puppeteer/Playwright、无 bot SDK），MIT。** 与现有 `.mjs` 同语言、跨平台、`npx` 可直接跑；CDP 客户端不依赖 Puppeteer/Playwright（沿用现有手写 CDP 客户端思路，避免装大依赖、避免下载浏览器）。配置用 YAML（唯一小依赖 `yaml`）或 JSON；adapter 通过目录约定/动态 import 加载。
4. **Feishu 只走现有「浏览器 CDP + 真实登录态」driver。** 不引入官方 bot / lark-cli / user OAuth 作为 driver；这些仅作为背景记录（§4）。
5. **Discord 同样只走「浏览器 + 真实登录账号 + CDP 操控」路线（v0.2 第二个 adapter）。** 与飞书共用 `BrowserCdpDriver`，只写 Discord 网页版聊天 UI 的 DOM 适配层（selectors/parse/send）；不接 bot token、不建 bot 应用、不做官方 bot gateway。候选 DOM 属性可参考 `Giathinh1234/bty`（MIT，`data/bty.mjs`）：`[data-list-id="chat-messages"]`、`li[id^="chat-messages-"]`、`[id^="message-content-"]`、`[id^="message-username-"] [data-text]`、`time[datetime]`、`div[contenteditable="true"][role="textbox"]` / `[data-slate-editor="true"]`；具体选择器与登录/发送/上传流程待实测。**Discord 网页自动化存在 ToS/封号风险，用户已知悉并接受**（README/DISCLAIMER 如实提示，不做合规说教）。
6. **MVP 范围（v0.1）**：通用内核（Envelope / Adapter 接口 / LoopRunner / StateStore / Outbox / Router / Endpoint / CLI / 配置）+ `feishu-cdp` adapter（文本收、文本发、图片发、登录检测/告警、基线/去重/断线恢复）+ `hc` 与 `command` endpoint + 测试（FakeAdapter + DOM fixture）+ MIT README。验收：改配置不改代码即可换群/换终端；72h 不丢不重；重启续跑；`npx channel-loop run/status/send/doctor` 可用。

---

## 2. 现有飞书桥（feishu-login）实现剖析

### 2.1 文件与职责

| 文件 | 行数 | 职责 | 可复用度 |
|---|---:|---|---|
| `lib-cdp.mjs` | 119 | 零依赖 CDP 客户端：`listTargets/getMessengerTarget/connect`，封装 `send/evaluate/evaluateFn/screenshot/clickAt/clickSelector/pressKey/insertText/on/close` | **高**：去掉 `messenger` 命名即通用 `BrowserCdpDriver` |
| `lib-feishu.mjs` | 289 | 常量（DIR/CDP_PORT/GROUP_NAME/URL/STATE/NOTES/HC/TARGET）、日志、state 读写、notes 更新、页面连接、`pageInfo`、`ensureSwarm`、`scrollChatToBottom`、`extractMessages`、输入框/草稿操作、`hcSend/hcSendTo` | **中**：拆为「通用 core（state/logger/sleep）」+「飞书页面适配（选择器与页面操作）」+「hc endpoint」 |
| `feishu-loop.mjs` | 258 | 主循环：启动/退出、Chrome 存活检查与自动重启、连接重试、页面/登录检查、进群、滚动抓取、首次基线、新消息判定、自己消息静默、`hc send t2n` 汇报、`discussion_worker` 转发、告警去重/恢复、心跳日志 | **高（机制）**：抽象为 `LoopRunner`；业务段（群名、汇报文案、转发终端）配置化 |
| `send-feishu.mjs` | 181 | 出站：读 stdin/`--text`/`--file`、去 `[发飞书]` 前缀、15s 同内容去重、登录/群检查、清残留草稿、插入并校验、点发送、检测新自身消息确认、Enter 兜底、写 outbox、截图、`hc send` 回报 | **高（管线）**：拆为 `send` 管线 + 飞书页面发送实现 |
| `start-chrome.sh` | 43 | 启动持久 profile 的无头 Chrome for Testing（固定端口 9333、`--remote-allow-origins=*`、mock keychain、禁用后台节流等） | **中**：改为跨平台 `ensureChrome()`（可配置二进制/端口/profile；macOS/Linux/Windows 查找 Chrome/Chromium） |
| `feishu-bridge-notes.md` | 87 | 运维笔记 + 自动更新 `last_seen` 块 | 文档/可选的 notes hook（非 core） |
| `feishu-bridge-state.json` | — | 运行状态（见 §2.4） | 映射为 schema 化的 state store |
| `feishu-send-outbox.json` | — | 最近 50 条发送记录（hash/msg_id/时间/预览） | 映射为 outbox + 幂等记录 |
| `feishu-loop.log` | 611 行 | 文本日志（心跳/新消息/发送/告警/错误） | 映射为结构化日志 |
| `im-discussion-log.md` / `cad-discussion-log.md` / `game-research-log.md` | — | 人工记录的业务讨论，不属桥代码 | 不迁移 |
| `chrome-profile/` | — | 持久浏览器登录 profile（含会话 Cookie） | 保持原地/移出仓库，需 gitignore + 权限保护 |
| 截图 `newmsg-*` / `send-success-*` / `alert-*` 等 | 34+44+ | 审计与排障用 | 新项目配置化截图保留策略 |

### 2.2 轮询 loop 机制（`feishu-loop.mjs`）

- **启动**：`main()` 记录 `LOOP_READY pid=... baseline=... poll_ms=...`；无单实例锁（靠外部管理进程）；`SIGTERM/SIGINT` 关闭 CDP 退出。
- **周期（默认 25s，环境变量 `FEISHU_POLL_MS` 限制在 20–30s）**：
  1. 无连接则 `connectWithRetry()`：先探 `http://127.0.0.1:9333/json/version`，不通则 `spawn start-chrome.sh`（detached），最多等 30s。
  2. `pageInfo()` 检查登录/页面：URL 命中 `accounts.feishu.cn` 或出现登录表单 → 截图 + `ALERT[login]` 一次性告警并等待；`hasFeed===0 && hasEditor===false` 则导航回 messenger 再检查，仍异常 → `ALERT[page]`。
  3. `ensureSwarm()`：当前页已是 `swarm`（`.chatWindow_chatName` 或输入框 placeholder）直接通过；否则在 `.a11y_feed_card_item` 中按标题精确匹配，必须**唯一候选**，点击后轮询 8s 验证进入，否则 `group-not-found` / `multiple-candidates` 告警。
  4. `scrollChatToBottom()` + 350ms → `extractMessages()`；若为空重试一次。
  5. **首次基线**：`state.initialized` 为假时，把当前 DOM 全部消息 id 记为 `seen_ids`、记录最后一条与 `baseline_at`，发「桥接就绪」消息后返回——历史消息不会当新消息汇报。
  6. **新消息判定**：`seen_ids` Set 差集；逐条更新 `last_seen_id`/`last_seen_time`；`m.self` 仅日志静默；对方消息 `reportNewMessage()`（截图 `newmsg-<id>.png`、`hc send t2n` 固定文案、`discussion_worker` 若激活且 `type==='text'` 再转发给 `terminals` 列表，去重、截断 6000 字）。
  7. 每轮 `saveState()` + `updateNotesLastSeen()`；无新消息时每 120s 打心跳日志。
- **告警机制**：`alertOnce(key, text)` 每个 key 只发一次 `hc send`，恢复时 `clearAlert` 发恢复消息；覆盖 `cdp/login/group/page` 四类。
- **异常恢复**：`cycle()` 抛错时记录 `CYCLE ERROR`、截图、关 CDP、`ALERT[cdp]`、立即 `ensureChromeRunning()`，下一轮重连。

### 2.3 消息提取与发送（`lib-feishu.mjs` / `send-feishu.mjs`）

- **提取 `extractMessages()`**：遍历 `.messageItem-wrapper[data-id]` → `.js-message-item.message-item`；跳过系统卡片（`system-text-background`）；去重 `data-id`；内容优先 `.message-content` 的 `innerText`，否则取 `innerText` 第 2/3 行兜底；类型按 class 前缀判 `text-message`/`card-message`/`*-message`；自己消息看 `message-self`；发送人取 `.message-info-name`，连续消息无发送人时回退上一个「自己/对方」发送人；时间取 `.message-timestamp`。
- **发送 `send-feishu.mjs`**：
  - 输入：`--file` / `--text` / `--stdin`（默认）/ 位置参数；去 BOM；去开头 `[发飞书]`；trim。
  - 幂等/防重：`sha256(norm(text))` 前 16 位；若 outbox 最后一条 hash 相同且 <15s 则拒绝并 `fail()`（会 `hc send` 失败告警）。
  - 发送前：连 CDP → `pageInfo` 登录检查 → `ensureSwarm` → 等 800ms → 读输入框（`.zone-container[contenteditable="true"]`）；若残留文本则全选删除，仍不干净则失败。
  - 输入：点击输入框 → `Input.insertText` → 等 600ms → 校验输入框文本与待发文本前 60 字匹配（不匹配则清空并失败）。
  - 发送确认：记录发送前消息 id 集合 → 点 `[class*="send__button"]` → 3.5s 内轮询 DOM 是否出现**新的自身消息**且内容匹配 → 失败则若输入框还有内容按一次 Enter 再等 4.5s → 仍无则清空输入框并失败。
  - 成功后：等 600ms 截图 `send-success-<ts>.png`，outbox 追加 `{at, hash, msg_id, time, text_preview}`，不写 state（避免与 loop 进程竞态，下一轮 loop 把自身消息静默记入 `seen_ids`），`hc send` 回报，stdout JSON。
  - 失败统一 `fail()`：截图、日志、`hc send`、stdout JSON、非零退出。

### 2.4 状态、日志、截图

- `feishu-bridge-state.json`（当前值：`seen_ids` 86 条、outbox 44 条、`initialized=true`、`group=swarm`、`last_seen_id=7721324303660125167`）：
  `initialized, group, seen_ids[], last_seen_id, last_seen_time, last_check_at, outbox[], incidents{}, baseline_at, im_discussion, discussion_worker{active, terminals, workers, started_at, scope}`。
  写入用 `tmp + rename` 原子替换；`seen_ids` 裁剪到最近 3000，outbox 裁剪到 50。
- `feishu-loop.log`：`[ISO 时间] 事件` 文本行（loop starting / BASELINE / heartbeat / NEW MESSAGE / forward / SEND OK / SEND FAILED / ALERT / RECOVERED / CYCLE ERROR）。
- `feishu-bridge-notes.md`：`<!-- LAST_SEEN_START -->` 区块由 loop 每轮重写（put 到 notes 里便于人/agent 读取当前进度）。
- 截图：新消息、发送成功/失败、告警各存一张 PNG 到工作目录；无自动清理。

### 2.5 图片发送现状

`im-discussion-log.md` 第 34 条记录了通过 CDP 发图的成功路径：输入区 `+` → `Image & Video` → `Page.setInterceptFileChooserDialog` + `DOM.setFileInputFiles` 注入文件 → 弹窗 `Send` → 截图为证（`21-image-selected.png`~`24-image-sent-confirm.png`，msg_id=7721037462327282683）。**这套操作目前没有封装成脚本**，只在讨论时通过临时 CDP 调用完成；产品化时应沉淀为 `feishu-cdp` 的 `sendMedia()` 与 `MessageType=image/file`。入站图片/文件目前仅提取文本，未解析媒体。

### 2.6 运行数据（截至 2026-12-20 17:58 本地观测）

- 日志 611 行：`NEW MESSAGE` 若干、`SEND OK` 44 次、`SEND FAILED` 0 次、`SEND FAIL` 截图 0 张、`newmsg-*.png` 34 张、`send-success-*.png` 44 张。
- 说明核心链路（轮询→去重→hc 唤醒→发送确认→审计）在单群场景已稳定跑通 3 天。

### 2.7 现有设计亮点（应保留进通用内核）

1. **真实登录态持久 profile**：免建应用/免审核/群成员看不出是 bot，能进任意已登录账号可见的群与私聊。
2. **DOM `data-id` 作为天然幂等键**：直接复用平台消息 id，不自己造 id。
3. **首次基线不刷历史**：`initialized` 标志，重启不重放历史。
4. **自己消息静默**：`message-self` 只入 seen 不触发，避免自问自答循环。
5. **发送以「出现新自身消息」作读回执**：不信任点击，不信任输入框，最终以 DOM 出现匹配的新消息为成功；失败有 Enter 兜底。
6. **发送前输入框校验与残留清理**：防误发、防拼接脏文本。
7. **同内容 15s 去重 + outbox 记录**：防 agent 重复调用刷屏。
8. **状态原子写**：tmp + rename；定时裁剪防膨胀。
9. **告警一次性 + 恢复通知**，崩溃自动重连/自动重启 Chrome。
10. **全程截图审计 + 文本日志**：排障可追溯。
11. **不写死业务在发送脚本里**：`[发飞书]` 约定 + `hc send` 回报，agent/终端只通过命令行契约交互。
12. **零重依赖 CDP 客户端**：不依赖 Puppeteer/Playwright，安装轻。

### 2.8 产品化要解决的耦合/缺口（中性清单）

| 现状 | 影响 | 通用化方向 |
|---|---|---|
| 常量硬编码在 `lib-feishu.mjs`：`DIR`、`GROUP_NAME='swarm'`、`TARGET_TERMINAL='t2n'`、`MESSENGER_URL`、`HC_BIN`、`CDP_PORT`、profile 路径 | 换群/换机器/给他人用都要改源码 | 全部进配置 + 环境变量插值；路径相对 `stateDir` |
| 业务逻辑混在 loop：`hc send t2n` 文案、`discussion_worker` 转发、`im_discussion`、notes 更新 | 渠道内核知道 hc 与具体业务 | 内核只产出 Envelope；唤醒/转发由 `router` + `endpoint` 插件完成；notes 变可选 hook |
| 单群单页假设（`ensureSwarm` 按名字找唯一群） | 不能同时盯多群/私聊/多账号 | adapter 声明 `conversations[]` 与能力；v0.1 可顺序轮询多会话，v0.2 多标签页/并发 |
| 循环是裸 `while + sleep`，无 pid/文件锁、无服务管理 | 易重复启动、重启靠手工 | `LoopRunner` + PID/锁 + `status.json`；`service install`（launchd/systemd）后置 |
| 无持久 outbox 重试（发送失败即告警放弃） | 临时网络/DOM 抖动会丢回复 | outbox 状态机 + 退避重试 + 幂等键；人工/agent 可查可重试 |
| 登录失效只告警等待 | 无人值守会停摆 | 状态机 `login_lost`，可通过 notifier 提醒；headless profile 重登流程文档化（后续可选扫码/短信辅助） |
| 图片/文件仅手工脚本外调用，入站媒体未解析 | 产品能力不完整 | 封装 `sendMedia()`；入站 media 元数据（v0.2） |
| 选择器散落在 `lib-feishu.mjs` 字符串里 | 平台改版难定位 | 集中 `selectors.ts` + `doctor` 自检 + DOM fixture 回归测试 |
| 日志为自由文本、告警状态仅在内存 | 机器难消费 | JSONL 结构化日志 + `status.json`；告警状态持久化 |
| state 无 schema 版本、字段混杂业务配置 | 升级/迁移困难 | `schemaVersion` + 迁移函数；运行状态与配置分离 |
| 依赖 `bun` 说明但代码只用 Node 内置 API | 运行前提模糊 | 统一 Node ≥22（全局 fetch/WebSocket 可用）或显式支持 Bun |
| 无测试、无健康检查命令 | 开源贡献门槛高 | `node:test` 单测 + adapter 契约测试 + `doctor` |

---

## 3. 开源同类项目对比（GitHub API 实测，2026-12-20）

数据来源：`gh api repos/<owner>/<repo>`，原始 JSON 见 `./data/*.json`。Star 数会变化，以抓取时为准。

### 3.1 主要竞品 / 参考项目表

| 项目 | Stars | 协议 | 语言 | 最近推送 | 接入路线 | 覆盖平台 / 能力 | 对本案的启示 |
|---|---:|---|---|---|---|---|---|
| [chenhg5/cc-connect](https://github.com/chenhg5/cc-connect) | 16,710 | README 写 MIT（**但仓库根目录无 LICENSE 文件，API license=404，待上游确认**） | Go | 2026-12-20 | 官方 bot API / 长连接（Feishu WS、Discord Gateway 等） | Feishu/Lark、DingTalk、Slack、Telegram、Discord、LINE、WeCom、Weibo、QQ、Matrix 等 13 平台；本地 Claude Code/Codex/Gemini CLI 等；Web UI、多 Bot relay、定时任务、权限模式、后台服务 | 「平台 adapter + engine」分层、per-session 管理、外部 adapter 通过 WebSocket Bridge Protocol 接入；证明多平台桥需求大，但全是 bot 路线 |
| [zarazhangrui/lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge) | 2,914 | MIT | TypeScript | 2026-08-31（已 ~4 个月未推） | 飞书 bot（PersonalAgent app，扫码建 app） | 飞书 ↔ Claude Code/Codex；流式卡片、per-chat/topic session、队列批处理、`/cd` `/ws` 命令、图片/文件入站、交互卡片、daemon (`launchd/systemd`)、数据目录 `~/.lark-channel`、访问控制（allowed users/chats/admins） | 配置/数据目录/访问控制/后台服务设计可直接借鉴；数据目录分层（config/sessions/media/logs/registry/locks）很清晰 |
| [deepcoldy/botmux](https://github.com/deepcoldy/botmux) | 2,467 | MIT | TypeScript | 2026-12-20 | 飞书 bot（扫码建应用） | 飞书/Lark ↔ 30+ coding CLI（含 **Pi**）；每个 DM/群/话题独立 live 流式 CLI 会话；实时卡片、多机器人协作、定时汇报、首版 `curl install.sh` / `npm i -g botmux` | 已明确支持 Pi；「一个会话一个 CLI 运行时」与我们的身份映射思路一致；分发方式（install.sh + npm）值得参考 |
| [larksuite/cli](https://github.com/larksuite/cli) | 18,442 | MIT | Go | 2026-12-17 | 官方 OpenAPI：`--as bot`（tenant token）/ `--as user`（OAuth user token）+ lark-event WebSocket 事件订阅 | 18 业务域、200+ 命令、26 agent skills；lark-im 收发/回复/搜历史/线程/卡片/上传下载；`--format json/ndjson`、`--dry-run`、schema 自省、keychain 凭证 | 官方 CLI 生态背景；属官方 API 路线，**本项目不采用**（仅记录，不进入 roadmap） |
| [openclaw/openclaw](https://github.com/openclaw/openclaw) | 396,488 | MIT | TypeScript | 2026-12-20 | 官方 bot/网关为主（本项目不采用其传输层），channel 以插件形式接入 | Feishu、Discord、Telegram、Slack、Matrix、WhatsApp 等 30+ 渠道；插件 SDK：channel plugin、inbound envelope、mention gating、access control、durable ingress、outbox/delivery custody、session binding、approvals、status/media | **「loop 渠道器」架构的最佳参考**：把「渠道传输」「inbound 归一化/路由/去重」「session 绑定」「投递/重试/回执」分成清晰子模块，且用 contract tests 约束插件（只借鉴内核分层，不采用 bot 接入） |
| [tunsuy/agentory-channels](https://github.com/tunsuy/agentory-channels) | 1 | Apache-2.0 | TypeScript | 2026-10-02 | 官方 SDK 长连接（Feishu WSClient 等） | `ChannelAdapter` 接口契约 + 参考实现（Feishu/DingTalk/WeCom/WeChat 个人号）+ 确定性 mock + 独立契约测试套件；`ADAPTER_API_VERSION` 只做加法；凭证卫生红线 | **ChannelAdapter 契约 + mock + 契约测试套件** 的范式可直接借鉴（尽管 star 少、是 Agentory 的配套层） |
| [xx025/openab](https://github.com/xx025/openab) | 47 | MIT | Python | 2026-09-01 | bot API | 把 agent 后端（CLI/API）接到聊天平台（Telegram/Discord…），可插拔 | 小型同类，说明「adapter 可插拔」是共性需求，但规模小 |
| [op7418/Claude-to-IM-skill](https://github.com/op7418/Claude-to-IM-skill) | 2,903 | MIT | TypeScript | 2026-03-23 | Telegram/Discord/Feishu 官方 bot | 用 skill 把 Claude Code/Codex 接到 IM | 「skill 方式接入 agent」的竞品，但非通用内核 |
| [nexu-io/nexu](https://github.com/nexu-io/nexu) | 3,296 | — | TypeScript | 2026-04-26 | 桌面客户端 | 一键把 OpenClaw agent 接到微信/飞书/Slack/Discord | 说明桌面端是上层壳，不是渠道内核 |
| [mautrix/discord](https://github.com/mautrix/discord) | 525 | AGPL-3.0 | Go | 2026-12-19 | Matrix↔Discord puppeting bridge（用户账号桥） | 双向消息/媒体/权限；AGPL | 「用户身份 puppeting」的成熟参照（技术+合规风险都要看；AGPL 不适合我们要的 MIT 生态） |
| [mautrix/telegram](https://github.com/mautrix/telegram) | 1,785 | AGPL-3.0 | Go | 2026-12-20 | 同上 | 同上 | 同上；消息 ID/去重/回填历史/断线恢复做了很多年，可读其思路 |
| [discordjs/discord.js](https://github.com/discordjs/discord.js) | 26,863 | Apache-2.0 | TypeScript | 2026-12-20 | 官方 Discord Bot Gateway | 完整 Discord API 封装（gateway/sharding/slash commands/buttons/threads/voice） | 官方 bot 路线背景；**本项目不采用**（不接 bot token / gateway） |
| [Rapptz/discord.py](https://github.com/Rapptz/discord.py) | 16,234 | MIT | Python | 2026-12-15 | 官方 Discord Bot Gateway | 同 discord.js（Python 生态） | 同上，不采用 |
| [slackapi/bolt-js](https://github.com/slackapi/bolt-js) | 2,961 | MIT | TypeScript | 2026-12-19 | 官方 Slack 平台框架 | Slack app 事件/命令/交互 | 官方 SDK 路线背景；不采用 |
| [Giathinh1234/bty](https://github.com/Giathinh1234/bty) | 0 | MIT | JavaScript | 2026-10-23 | 原生 CDP + Node 22 内置 WebSocket（无依赖，单文件 `bty.mjs`） | 终端驱动专用 Chromium 窗口；`bty msg` 对 Discord 聚焦 composer/输入/发送，`bty history` 抓取频道消息；使用 `Emulation.setFocusEmulationEnabled` + `Input.insertText`/key 事件驱动 Slate；状态含 pinned tab/lock/profile | **Discord 网页 CDP 的直接参考**：证明 Node≥22 手写 CDP 可行；提供候选选择器与 Slate 输入技巧（`data-list-id="chat-messages"`、`li[id^="chat-messages-"]`、`[id^="message-username-"] [data-text]`、`[id^="message-content-"]`、`time[datetime]`、`form div[contenteditable="true"][role="textbox"]`）；需在本机实测验证。另 `liu3207111-ai/antigravity-bridge`（0★）用 CDP 桥飞书+Antigravity，均为零散小项目 |
| 其他 CDP 搜到的项目（`discord cdp automation` / `feishu cdp bridge`） | ≤50 | — | — | — | 浏览器自动化 | 结果很少：多为桌面 Discord 客户端操作、Discord Activity 游戏脚本或 ≤10★ 桥接脚本 | **「浏览器 CDP 真实登录态」作为通用开源渠道器几乎空白**，是差异化机会；也说明它小众、受众偏极客 |

补充事实：
- `cc-connect` README 里写 `MIT License`，但 `gh api repos/chenhg5/cc-connect/license` 返回 404、根目录文件列表无 `LICENSE`（截至抓取时）。如果要参考其代码需注意此问题；仅参考设计思路无碍。
- `lark-coding-agent-bridge` 最近 push 2026-08-31；`botmux`、`cc-connect` 仍每日活跃（2026-12-20）。
- 搜索还发现若干 2026 年新项目：`feir/feishu-bridge`（43★，Python，飞书远程操控 Codex/Claude Code/**Pi**）、`amlyczz/dsh-lark-link`（47★）、`PlutoKeating/dsh-lark-bot`（45★）、`Blackman99/agent-feishu-channel`（44★）。都走官方 bot/扫码 app 路线，未形成浏览器 CDP 通用内核。
- Discord Web 参考实现 `Giathinh1234/bty`（MIT，0★，2026-10-23）：单文件 `bty.mjs`、Node≥22 零依赖、原生 CDP；`DISCORD_HARVEST_JS` 用 `[data-list-id="chat-messages"]` + `li[id^="chat-messages-"]` 抽取 `{id, author, ts, edited, text}`（虚拟滚动只看到已渲染消息）；composer 用 `form div[contenteditable="true"][role="textbox"]` / `div[contenteditable="true"][data-slate-editor="true"]`，并需清掉 `[data-slate-placeholder]`、用 `Emulation.setFocusEmulationEnabled` + `Input.insertText` 驱动 Slate；频道上下文可由 `aria-label` 或 `document.title`（`(935) Discord | #general | My Guild`）回退。代码已存 `data/bty.mjs`，未在本机运行验证。

### 3.2 可借鉴的架构点（来自上述项目）

| 借鉴点 | 来源 | 怎么用在本项目 |
|---|---|---|
| `ChannelAdapter` 契约 + `ADAPTER_API_VERSION` 只加不改 + 独立契约测试套件 + deterministic mock | agentory-channels | 统一 `ChannelAdapter` 接口；写 `defineAdapterContractTests()`，Feishu/Discord（均 browser-cdp）/Fake 都跑同一套 |
| inbound envelope 归一化 + 路由 + mention/access gating + session binding + durable ingress/outbox/回执 | OpenClaw 插件 SDK/`src/channels/message/*` | 内核拆 `Envelope` / `Router` / `StateStore` / `Outbox` / `LoopRunner`；access/allowlist 与 `addressed` 判定内建 |
| `~/.<app>/{config.json,profiles/<p>/{sessions.json,media/,logs/}}` + `registry/locks` + 原子锁 | lark-coding-agent-bridge | 统一 `stateDir`（默认 `~/.channel-loop`）：`config.yaml`、`state/<channel>.json`、`media/`、`logs/`、`locks/`、`runtime/status.json` |
| daemon 化：`run` 前台调试 + `start/stop/status/restart` + launchd/systemd 服务文件 + `LARK_CHANNEL_HOME` 迁移全部状态 | lark-coding-agent-bridge / cc-connect | CLI v0.1 先 `run/status/doctor/send`；v0.2 加 `service install` |
| 访问控制：默认只允许所有者；allowed users / allowed chats；群里仅 @/回复才触发；陌生人静默 | lark-coding-agent-bridge | 配置 `access.allowedConversations/allowedSenders/requireMention`；默认只监听显式配置的会话 |
| 多平台 bridge 外部 adapter 协议（WS 双向） | cc-connect `docs/bridge-protocol.md` | v0.2 可考虑「外部 adapter 进程」协议（先不需要，目录插件够用） |
| `install.sh` / npm / GitHub Releases 分发 | botmux / lark-coding-agent-bridge | 分发按 npm/npx 为主，后续补 install.sh/brew |
| 消息 ID 去重 + 历史回填 + 断线后补拉 | mautrix bridges | 我们的 cover 层：`seen_ids` + `last_seen_id` 不够表达排序；见 design 的 cursor 设计 |
| Discord 网页 CDP：Slate 输入、虚拟列表抓取、composer/上下文探测、pinned tab 锁、`Emulation.setFocusEmulationEnabled` | `Giathinh1234/bty`（MIT） | Discord adapter 的 `page.ts/selectors.ts/parse.ts/send.ts` 方法与候选选择器；与现有飞书 CDP 客户端合并为通用 `BrowserCdpDriver` |

### 3.3 差异化定位

- 竞品关键词：`bot token`、`建应用`、`扫码`、`WebSocket/Gateway`、`卡片流式`、`coding CLI`。
- 本项目关键词：**`loop` + `真实账号/浏览器登录态` + `免申请免审核` + `CDP 驱动` + 多 IM DOM 适配层可插拔**；核心价值是让任何已有 IM 账号（先用飞书，后 Discord/其他网页版 IM）以最小门槛被 loop 轮询/收发/agent 接管。
- 与竞品是**路线差异**而非同一路线替代：竞品全走官方 bot/建应用；本项目明确**只做浏览器 + 真人账号**，把「通用 BrowserCdpDriver + 各渠道 DOM 适配 + 通用 loop/状态/发送管线」做成开源内核。Discord 路线用户已知悉并接受 ToS/封号风险。

---

## 4. 路线对比（按用户拍板：全部走「浏览器 + 真实登录态 + CDP」，不搞 bot/官方 API）

> 用户已明确拍板：**channel-loop 都是浏览器 + 真人账号的，不搞 bot**。因此下表保留其他路线仅作背景与"明确不采用"的说明，不进入 roadmap、不作为可选 driver。

### 4.1 飞书

| 维度 | **A. 浏览器/CDP 真实登录态（本项目采用，唯一路线）** | B. 官方 bot（自建应用 + OpenAPI/WS 事件 / lark-cli `--as bot`）— **不采用** | C. user OAuth（lark-cli `--as user`，真实用户 token）— **不采用** |
|---|---|---|---|
| 决策 | ✅ v0.1 唯一实现；现有 `feishu-login` 已跑通 | ❌ 需建应用/审核/拉机器人；身份是 bot 不是真人 | ❌ 仍需 App 壳 + OAuth；本质是 API token 路线 |
| 前置成本 | 零申请；一份已登录 Chrome profile（手机号+短信验证码登录一次） | 建应用/配 scopes/发布/可用范围 | 需自建 App + 用户授权 |
| 部署 | 本机/服务器跑 headless Chrome + loop（顺带浏览器缓存开销，可接受） | 进程轻；WS 长连接不需公网 IP | 同 B |
| 身份与能力 | 就是真实账号本人；文本/图片/文件/任意已登录可见会话；DOM 解析上限受页面结构约束，图片发送已验证可行（CDP 文件选择器注入） | 官方事件/卡片/审批等能力完整，但机器人身份可见 | 取决于 scopes/租户策略 |
| 稳定性/维护 | DOM 改版需维护选择器；登录态过期需重登；Chrome 崩溃可自动重启（现有机制） | 接口稳定 | 同 B |
| 已知事实/未验证 | 已实测跑通 3 天（§2.6：44 发 0 失败、34 新消息） | lark-cli 18,442★ MIT（实测元数据）；事件/幂等未实测 | 前轮 `im-discuss/lark-cli-research.md`，未实测；已卸载清理 |

**结论**：飞书只实现 `feishu-cdp`（复用现有浏览器桥），B/C 只作为背景记录，不在代码/配置/文档中提供入口。

### 4.2 Discord

| 维度 | A. 官方 bot + Gateway（discord.js）— **不采用** | **B. 浏览器/CDP + 真实登录账号（Discord Web）— 本项目采用，唯一路线** | C. 用户 token 直连 API / selfbot 库 — **不采用** |
|---|---|---|---|
| 决策 | ❌ 不接 bot token、不建 bot 应用、不做官方 gateway | ✅ v0.2 第二个 adapter；与飞书共用 `BrowserCdpDriver`，只写 Discord DOM 适配层 | ❌ 直接操作私有 API/token，风险与技术路线均不选 |
| 前置成本 | 建应用、开 intents、邀请 bot、token 管理 | 持久 Chrome profile 登录 Discord Web（一次登录，profile 复用），零申请 | 提取用户 token |
| 技术实现 | discord.js（26.8k★ Apache-2.0）连 Gateway | CDP 驱动 Discord Web：React + Slate 编辑器 + CSS Modules 混淆类名 + 虚拟滚动；有可用的稳定 `id`/`aria`/`data-*` 属性可抓（见 §3.1 bty 项目代码：`[data-list-id="chat-messages"]`、`li[id^="chat-messages-"]`、`[id^="message-content-"]`、`[id^="message-username-"]`、`time[datetime]`、`div[contenteditable="true"][data-slate-editor="true"]`），具体选择器待实测 | 反检测/风控对抗 |
| 身份与能力 | 机器人身份（显眼、可被 @） | 真实账号本人；文本/图片/文件/私聊/服务器/线程（取决于网页版 UI） | 受 API 限制 |
| 稳定性/维护 | 高（成熟库） | 中低：DOM/前端框架改版需维护选择器；虚拟滚动只渲染窗口内消息（与飞书同构的限制） | 低 |
| 风险/已知事实 | — | **Discord 网页自动化与 self-bot 等效，可能违反 Discord ToS 并有封号风险——用户已知悉并决定接受**；未实测登录态自动化流程/选择器 | 明确违规风险，不实现 |

**结论**：Discord 只实现 `discord-cdp`（浏览器 + 真实登录账号），v0.2 交付；不做 bot/gateway，不把官方 bot 路线留作默认/推荐或可选 driver。Discord 网页版 DOM 细节（选择器/虚拟滚动/上传弹窗）列为 v0.2 调研实现项，先按上述候选属性写方法与 fixtures，标注未实测。

## 5. 待验证问题（写进 README/issue 的 uncertainty 清单）

1. `feishu-cdp` 入站媒体（图片/文件/卡片/回复/线程）DOM 结构未系统验证；当前只提取文本，遇到非文本消息仅保留 `type` 与空文本。
2. `feishu-cdp` 多群/私聊切换在 DOM 上的可靠定位（当前按群标题唯一匹配；重名群/折叠列表/虚拟滚动会失败）。
3. 图片/文件发送：已验证手工 CDP 流程（`Page.setInterceptFileChooserDialog` + `DOM.setFileInputFiles`），尚未封装成稳健函数（多文件/大小限制/进度/超时/失败重试）。
4. 飞书登录态过期后的无人值守恢复方案（当前只告警等待人工短信验证码）。
5. Discord Web（浏览器 + 真实账号）DOM 结构未实测：来自 `Giathinh1234/bty`（MIT，0★，2026-10-23）的候选选择器（`li[id^="chat-messages-"]`、`[id^="message-username-"] [data-text]`、`[id^="message-content-"]`、`[data-list-id="chat-messages"]`、`form div[contenteditable="true"][role="textbox"]` / `[data-slate-editor="true"]`）需在真实登录态下验证；虚拟滚动、消息分组/连续消息发送人回退、图片/文件发送与上传弹窗、登录失效判定待实测。
6. Discord 网页自动化的 ToS/封号风险已在 README/DISCLAIMER 如实说明（用户已知悉并接受，不作合规说教、不因此退化为 bot 路线）。
7. Chrome 自动查找/启动在不同平台（macOS/Linux/Windows）的路径与 headless 参数差异（现 `start-chrome.sh` 只用 Chrome for Testing 的绝对路径 + 一段被占位符化的 UA）。
8. 多实例并发/锁：现有 loop 无锁，新内核用 PID lock 防止同一 profile 启动两个实例；Discord 与飞书 profile 建议分开目录/端口以隔离登录态。

---

## 6. 本地产物清单

| 路径 | 内容 |
|---|---|
| `research.md` | 本文件 |
| `design.md` | 通用 loop 渠道器方案 / repo 计划 / MVP 验收 / 接口骨架 |
| `data/*.json`, `data/*.md`, `data/bty.mjs` | GitHub API 抓取的仓库元数据、README、搜索结果、Discord CDP 参考实现代码（`bty.mjs`） |
| `skeleton/` | 最小接口骨架与示例配置（非完整实现，不建仓库） |
