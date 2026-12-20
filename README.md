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

## 安装 / 换机器快速开始（git clone → 最少步骤可用）

需要 **Node.js ≥ 22** 和一个已安装的 Chrome/Chromium（自动探测；不需 Puppeteer/Playwright，不需任何 bot SDK，也不需要把脚本安装到全局 PATH）。

```bash
git clone <your-repo-url> channel-loop
cd channel-loop
npm ci                       # 或 npm install

./bin/channel-loop init      # 创建 ~/.channel-loop（config.yaml + state/runtime/logs/media/profiles/locks），并探测本机 Chrome
# 编辑 ~/.channel-loop/config.yaml：改成你的 tenant URL、群名、endpoint/routes（示例是占位符）

./bin/channel-loop login     # 首次登录：打开有头 Chrome 用持久 profile 登录一次（或复制已有已登录 profile 到 profileDir）
./bin/channel-loop doctor    # 自检：配置 / stateDir / Chrome / CDP / 登录态 / 群定位 / endpoint
./bin/channel-loop run       # 前台启动 daemon；后台可用 nohup/tmux（service install 见 roadmap）

./bin/feishu-send "hello"    # 仓库内统一发群脚本（缺 dist 时自动构建；经 daemon IPC/Outbox/读回）
./bin/channel-loop send --text "带图" --media ./pic.png --json
```

- 仓库内自带可执行入口（跟着仓库版本走，换机器 clone 即可用，**无需** `npm i -g` 或往 `~/.local/bin` 装 wrapper）：
  - `bin/channel-loop`：转发到仓库自身 `dist/cli.js`；缺 `dist/` 且已有 `node_modules` 时自动 `npm run build`，否则给出明确构建提示。
  - `bin/feishu-send`：默认发到 `swarm` 群的封装（等价于 `bin/channel-loop send --to swarm ...`）；支持位置文本、stdin、`--text/--media/--idempotency-key/--dry-run/--json` 透传。
- **浏览器自动探测**：`driverConfig.chromePath: auto`（默认）会按 `CHANNEL_LOOP_CHROME` / `CHROME_PATH`、系统 Chrome/Chromium/Edge/Brave、`~/.omp/puppeteer/chrome` 与 `~/.cache/puppeteer/chrome` 下的 Chrome for Testing、Linux PATH 等顺序查找；不会写死 `/Users/...` 或机器路径。若复用已有登录 profile，请用与创建该 profile 相同大版本的 Chrome（本机旧 profile 由 Chrome for Testing 157 创建，所以本地 config 显式指向它；新机器用 auto/默认即可）。
- `./bin/channel-loop login` 打开有头 Chrome（关闭 `--headless`）并停在该 profile 的 messenger 页面，登录后按 Enter 关闭并落盘 Cookie。
- 可选：`npm run start`（= run）、`npm run doctor`（= doctor）；包内 `bin` 字段为 `channel-loop` / `cloop` / `feishu-send`，仅在想全局安装时存在，非必须。

### 统一发群方式（替代已下线的旧桥 `hc send t2t [发飞书]`）

统一入口在**仓库内**（版本化、随仓库走，任何 worker/终端调用仓库路径即可，不用全局安装）：

```bash
# 在仓库根目录（或用绝对仓库路径 <repo>/bin/feishu-send；脚本会自行解析仓库位置与 dist，可在任意 cwd 调用）
./bin/feishu-send "消息内容"
echo "消息内容" | ./bin/feishu-send
./bin/feishu-send --dry-run --text "先演练" --json
./bin/feishu-send --text "[发飞书]兼容旧前缀" --json

# 等价 CLI
./bin/channel-loop send --text "消息内容"
./bin/channel-loop send --channel feishu-main --to swarm --text "reply" --idempotency-key reply:<msg_id> --json
./bin/channel-loop send --text "带图" --media ./pic.png --json
# 或直接用仓库内 dist：node <repo>/dist/cli.js send --text "..."
```

- 所有发送都经运行中的 daemon IPC → Outbox（幂等键/15s 内容去重/重试/卡死恢复）→ 浏览器输入校验 → 发送后读回新自身消息 → 返回真实 `msgId`/截图；daemon 未运行会安全失败。
- **`[发飞书]` 约定**：`input.stripPrefixes` 默认包含 `[发飞书]`，正文前缀自动剥掉；`feishu-send "[发飞书]内容"` 实际发到群里不含前缀，不会因此重复发送。
- 若 `dist/cli.js` 不存在：脚本会在已有 `node_modules` 时自动 `npm run build`，没有 `node_modules` 时提示 `npm ci && npm run build`。
- 不再向 `~/.local/bin` 等全局 PATH 安装 wrapper；换机器只需 clone + `npm ci`。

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
