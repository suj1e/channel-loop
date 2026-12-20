# channel-loop

> **浏览器 + 真人账号的通用 loop 渠道器**：用已登录的浏览器（Chrome/Chromium + CDP）盯着你的 IM 会话，把新消息按规则推给本地 agent（hc 终端 / pi / 任意命令），并通过稳定 CLI 把文本、图片发回会话。
>
> **只做浏览器 + 真实登录账号，不搞 bot**：不接 bot token、不建 bot 应用、不做官方网关/官方 API。先接 **Feishu（飞书）**（v0.1），后续加 **Discord**（v0.2，同样浏览器登录真人账号 + CDP）。

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![node >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org)

---

## 这是什么

```
  ┌────────────────────┐   CDP    ┌──────────────────────────────────────────┐
  │ Chrome profile A   │◀────────▶│ channel-loop daemon                      │
  │ (Feishu, 真实登录) │          │  Feishu adapter (DOM selectors/parse/    │
  └────────────────────┘          │  send/media)                             │
  ┌────────────────────┐   CDP    │        │ Envelope                      │
  │ Chrome profile B   │◀────────▶│  Discord adapter (v0.2)               │
  │ (Discord, 真实登录)│          │        ▼                                 │
  └────────────────────┘          │  LoopRunner → Ingress → Router →         │
  ┌────────────────────┐          │  Endpoints (hc / command / file)         │
  │ CLI / agent        │◀─ IPC ──▶│  Outbox (幂等/读回/重试) · StateStore    │
  │ channel-loop send  │          └──────────────────────────────────────────┘
  └────────────────────┘
```

- **真实登录态**：持久 Chrome profile（Cookie/本地存储），免建应用、免审核、免拉机器人，真实账号能进任意群/私聊。
- **loop 内核**：轮询 → 首次基线 → `data-id` 去重 → 自己消息静默 → 路由/身份映射 → hc/命令/文件 endpoint；告警去重与恢复通知；原子写 state；截图审计。
- **出站**：daemon 独占 CDP（串行锁），CLI 经本地 IPC 发送；同内容 15s 去重；`--idempotency-key` 幂等；以「DOM 出现新自身消息」作发送读回执；失败结构化重试/告警。
- **渠道适配层**：通用 `BrowserCdpDriver` + 各渠道 `adapters/<channel>-cdp/{selectors,parse,page,send,media}`。

## 非目标（明确不做）

- ❌ 不接 bot token、不建 bot 应用、不做官方 bot gateway（Discord Gateway / 飞书官方 bot）。
- ❌ 不引入 `discord.js`、lark SDK、`lark-cli`、OAuth user token、selfbot/user-token 直连 API。
- ❌ 不做自有 IM/多租户 SaaS。
- ✅ 只做浏览器 + 真实登录账号 + CDP 驱动的通用 loop 渠道器。

---

## 安装

需要 **Node.js ≥ 22**（原生 `fetch`/`WebSocket`）和一个已安装的 Chrome/Chromium；不需要 Puppeteer/Playwright。

```bash
# 从仓库安装（npm 发布前的本地安装方式）
npm install
npm run build
npm install -g .        # 或直接：node dist/cli.js <command>

# 发布后：
# npm i -g channel-loop
# npx channel-loop ...
```

## 快速开始（Feishu）

```bash
# 1. 初始化 state 目录与示例配置（默认 ~/.channel-loop）
channel-loop init

# 2. 编辑 ~/.channel-loop/config.yaml：
#    - driverConfig.url 改成你的租户 messenger URL（示例是占位符）
#    - conversations[].match.name 改成要盯的群名
#    - endpoints / routes / notifiers 按需改（默认推给 hc 终端 t2n）

# 3. 准备登录态 profile（二选一）：
#    a) 复制一份已登录飞书的 Chrome profile 目录到
#       ~/.channel-loop/profiles/feishu-main/chrome-profile
#       （若复制的是仍在运行的 profile，请删掉副本里的 SingletonLock/Cookie/Socket）
#    b) 或让 channel-loop 用该 profile 启动 Chrome 后，在窗口里登录一次（会持久保存）

# 4. 自检：配置 / 状态目录 / Chrome / CDP / 登录态 / 群定位 / endpoint
channel-loop doctor

# 5. 启动 daemon（前台；后台运行可用 tmux/nohup，service 管理见 roadmap）
channel-loop run

# 6. 查看状态 / 日志
channel-loop status
channel-loop logs -f

# 7. 发消息（经 daemon IPC / Outbox，默认 15s 同内容去重 + 幂等键 + 读回确认）
channel-loop send --text "hello"                       # 单 channel/单会话可省略 --channel/--to
channel-loop send --channel feishu-main --to swarm --text "带图" --media ./pic.png
echo "长文本" | channel-loop send --stdin
channel-loop send --text "先演练" --dry-run --json
channel-loop send --channel feishu-main --to swarm --text "reply" --idempotency-key reply:<msg_id> --json
```

### 统一发群方式（替代已下线的旧桥 `hc send t2t [发飞书]`）

- 本机已提供封装脚本，任何 worker/终端可直接调用：
  - `/Users/sujie/.local/bin/feishu-send "消息内容"`（或 `echo "消息" | /Users/sujie/.local/bin/feishu-send`）
  - `/Users/sujie/.local/bin/channel-loop send --text "消息内容"`（等价，默认读取 `~/.channel-loop/config.yaml`）
  - 完整参数：`channel-loop send --channel feishu-main --to swarm --text "..." [--media <path>] [--idempotency-key <key>] [--dry-run] [--json]`
- 所有发送都经运行中的 daemon IPC → Outbox（幂等键/15s 内容去重/重试）→ 浏览器输入校验 → 发送后读回新自身消息 → 返回真实 `msgId`/截图；daemon 未运行会安全失败。
- **`[发飞书]` 约定**：`input.stripPrefixes` 默认包含 `[发飞书]`，正文前缀会自动剥掉；仍兼容 `feishu-send "[发飞书]内容"` 或 `channel-loop send --text "[发飞书]内容"`，实际发到群里不含前缀，不会因此重复发送。

> 默认**只收不自动回**：新消息通过配置的 `routes` 推给 agent，发消息必须显式调用 `send`（或在你自己 agent 侧决定）。兼容旧习惯：`input.stripPrefixes: ["[发飞书]"]` 会剥掉正文前缀。

## 配置

完整示例：`config/feishu-cdp.example.yaml`；字段说明见 `docs/configuration.md`。要点：

- `channels[]`：每个渠道一个独立 Chrome profile + CDP 端口（`driverConfig.cdpPort/profileDir/url/chromePath`）。
- `conversations[]`：要盯的群/私聊，`match.name` 精确且唯一匹配。
- `endpoints[]`：`hc`（`hc send <target> <text>`）、`command`（环境变量 `CHANNEL_LOOP_ENVELOPE` + stdin JSON）、`file`（追加 JSONL）。
- `routes[]`：按顺序 first-match-wins；同一条规则可写多个 endpoint 做扇出。
- `notifiers[]`：`login_lost / page_changed / disconnected / recovered / send_failed` 告警，支持 `hc` 与 `stdout`。
- 配置支持 `${ENV}` / `${ENV:-default}` 插值；相对路径以配置文件目录为基准。
- `access`：会话/发送人白名单、`requireMention`、`maxSendsPerMinute`；`security`：日志脱敏、消息正文记录开关。

## 命令参考

```
channel-loop init [--state-dir <dir>] [--force]
channel-loop doctor [--config <path>] [--channel <id>] [--json]
channel-loop run [--config <path>] [--channel <id>] [--once]
channel-loop status [--config <path>] [--json]
channel-loop send --channel <id> --to <conversation> (--text "..." | --stdin | --file <path>)
                 [--media <path>]... [--idempotency-key <key>] [--dry-run] [--direct] [--json]
channel-loop channels list [--config <path>] [--json]
channel-loop state show [--config <path>] [--channel <id>] [--json]
channel-loop logs [--config <path>] [--lines N] [--follow]
```

- `run --once`：只跑一轮（cron/测试/只读影子验证）。
- `send` 默认经 daemon IPC（daemon 未运行时提示启动，或 `--direct` 直连）；`--dry-run` 不发消息、不改 state。
- `--idempotency-key reply:<触发消息 msgId>`：同一触发消息最多发一条回复。

## 接入 agent（hc / pi / 任意命令）

- **入站**：Envelope 字段 `channel / conversation / sender / msgId / text / media / type / ts / receivedAt / addressed`；`hc` endpoint 模板占位符 `{conversationName} {sender} {ts} {text} {msgId} {receivedAt} {type}` 等；`command` endpoint 可直接接 pi 或任意脚本。
- **出站**：agent 调 `channel-loop send ... --json`，读 `msgId`/`ok`/`error.code`；建议带 `--idempotency-key`。
- 示例见 `examples/skills/channel-loop/SKILL.md`、`docs/agents.md`。

## 架构与文档

- `docs/architecture.md`：内核/Driver/Adapter/Outbox/State/IPC 设计
- `docs/configuration.md`、`docs/cli.md`、`docs/agents.md`
- `docs/adapters.md`：如何新增一个浏览器 DOM 渠道适配层
- `docs/testing.md`：自动化测试 + 真机 e2e 清单
- `docs/migration-from-feishu-login.md`：从现有 `feishu-login` 桥迁移（独立 profile 并行验证）
- `docs/verification-shadow.md`：v0.1 只读影子验证记录
- `docs/research.md`、`docs/design.md`：调研与方案设计原文

## Roadmap

- **v0.1.0（当前）**：通用内核（Envelope / BrowserCdpDriver / LoopRunner / StateStore / Outbox / Router / Endpoints / CLI / 配置）+ `feishu-cdp` adapter（文本收、文本发、图片发、登录/页面告警、基线/去重、自身静默、重启续跑）+ 测试/文档。
- **v0.1.x**：多会话健壮性、入站 @/reply 解析、outbox 自动重试/崩溃读回完善、`service install`（launchd/systemd）、notes hook。
- **v0.2.0**：`discord-cdp` adapter（浏览器登录真人账号 + CDP 操控 Discord 网页版聊天 UI；候选选择器与流程见 `docs/design.md` §6，需实测）+ 多 Chrome profile 并行 + 外部 adapter/endpoint 插件 + health HTTP。
- **v0.3.0**：入站媒体/文件下载、飞书卡片/线程、`pi` endpoint、SQLite state、配置热重载、Docker/brew/install.sh。

## 安全与风险提示

- **profile 就是登录凭据**：`~/.channel-loop/profiles/`（含 Chrome profile）、`state/`、`media/`、`logs/` 已在 `.gitignore` 中，**绝不提交**；`stateDir` 默认权限 0700。
- 截图/日志可能包含聊天内容：仅本地保存，默认保留策略可配；`security.redactSecrets` 默认开启。
- **飞书**：使用自有账号网页正常操作，请遵守所在租户规定；避免高频/群发（有 `maxSendsPerMinute`）。
- **Discord（v0.2）**：浏览器自动化用户账号与 self-bot 等效，可能违反 Discord ToS 并有封号风险；用户已知悉并接受该方案，项目仅作事实提示，不提供 bot 替代路线。建议使用个人测试账号与独立 profile。

更多见 `DISCLAIMER.md`、`SECURITY.md`。

## 开发与测试

```bash
npm install
npm test          # vitest：内核/FakeAdapter/outbox/router/config/feishu parse/endpoints/IPC/lock
npm run typecheck
npm run lint      # biome
npm run build     # dist/cli.js
```

## License

[MIT](LICENSE)
