# Configuration reference

Config is YAML with `${ENV}` / `${ENV:-default}` interpolation. Relative paths resolve against the config file directory; `~` expands to home. Unknown keys are rejected at top-level/known blocks. Example: `config/feishu-cdp.example.yaml`.

## Top level

| Key | Default | Meaning |
|---|---|---|
| `version` | required `1` | schema version |
| `stateDir` | `~/.channel-loop` | state/logs/media/profiles/locks root (0700) |
| `logLevel` | `info` | `debug|info|warn|error` |
| `dedupeWindowMs` | `15000` | same-content outbound dedupe window |
| `seenMax` | `3000` | bounded seen msg ids per conversation |
| `channels[]` | required | one per IM account/browser profile |
| `endpoints[]` | `[]` | delivery targets |
| `routes[]` | `[]` | identity mapping / routing rules |
| `notifiers[]` | `[]` | alert/recovery targets |
| `access` | see below | filters/rate limit |
| `input` | `{stripPrefixes:[]}` | strip prefixes from outbound text |
| `security` | `{redactSecrets:true, logMessageText:true}` | logging controls |

## channels[]

| Key | Default | Meaning |
|---|---|---|
| `id` | required | unique channel id (used in state key, CLI `--channel`) |
| `platform` | required | `feishu` in v0.1; `discord` planned v0.2 |
| `driver` | `browser-cdp` | only supported driver |
| `pollMs` | `25000` | loop interval (min 1000) |
| `driverConfig.cdpPort` | `9333` | Chrome remote debugging port (unique per channel) |
| `driverConfig.chromePath` | `auto` | `auto` detects Chrome/Chromium/Chrome-for-Testing; or explicit path; env `CHANNEL_LOOP_CHROME`/`CHROME_PATH` override |
| `driverConfig.profileDir` | required | persistent Chrome profile dir (login state) |
| `driverConfig.url` | required | messenger URL to open (placeholder `<tenant>`); login URL patterns default to `accounts.feishu.cn` |
| `driverConfig.headless` | `true` | run Chrome headless |
| `driverConfig.autoLaunch` | `true` | launch Chrome if CDP port not reachable |
| `driverConfig.launchArgs` | `[]` | extra Chrome flags |
| `driverConfig.loginUrlPatterns` | `[]` | URL substrings meaning login lost |
| `conversations[]` | required | `{id, match:{name?,type?,nativeId?}, open?:{via?:url|list-click,url?}}` |
| `screenshot` | enabled/onNewMessage/onSend/keepDays=14 | audit screenshots under `media/<channel>/` |
| `senderNameFallback` | `true` | consecutive messages with hidden sender reuse last sender name |
| `selectors` | `{}` | optional overrides for DOM selectors (see `src/adapters/feishu-cdp/selectors.ts`) |

## endpoints[]

| Kind | Required | Behaviour |
|---|---|---|
| `hc` | `target` (optional `hcBin` default `hc`, `format`, `maxChars` default 6000, `oneLine`) | spawns `hc send <target> <text>` with template vars `{channel}{platform}{conversationId}{conversationName}{sender}{ts}{text}{msgId}{receivedAt}{type}` |
| `command` | `command`, `args[]` | spawns command; Envelope JSON in env `CHANNEL_LOOP_ENVELOPE` and stdin |
| `file` | `path` | appends Envelope JSON line |
| `webhook` | `url` | planned (returns unsupported error in v0.1) |

## routes[]

`{ match: {channel?, conversation?, types?, senderIsSelf?, senderNames?, addressedOnly?}, endpoints: [...] }`

- Rules are evaluated in order, **first match wins**; fan out by listing multiple endpoints in the winning rule.
- `conversation` matches conversation `id` or `name`.
- `types`: `text|card|image|file|audio|system|unknown`.
- `senderIsSelf` defaults to not-self (self messages never route).
- `addressedOnly: true` requires `env.addressed === true` (Feishu DOM mention/reply detection is not implemented in v0.1; keep false).

## notifiers[]

`{ kind: hc|stdout, hcBin?, target?, events?: [...] }` — default events: `login_lost, page_changed, disconnected, recovered, send_failed`. Alerts fire once per active state and clear with a `recovered` notification.

## access

`allowedConversations` (ids/names, empty = configured conversations), `allowedSenders` (names, empty = all), `requireMention` (default false; DM exempt), `maxSendsPerMinute` (default 12 per conversation; 0 = unlimited).
