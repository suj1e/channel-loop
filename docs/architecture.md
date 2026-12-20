# Architecture

See also `docs/design.md` (full design notes with research context) and `docs/research.md`.

## Layers

```
CLI / agent ──IPC (127.0.0.1 + bearer token)──┐
                                               ▼
                                     channel-loop daemon
  ┌───────────────┐   CDP    ┌──────────────────────────┐
  │ Chrome A      │◀────────▶│ BrowserCdpDriver          │
  │ persistent    │          │  client.ts / chrome.ts    │
  │ profile       │          └────────────┬─────────────┘
  └───────────────┘                       │ CdpPage
                               ┌──────────▼─────────────┐
                               │ FeishuCdpAdapter       │
                               │  page / parse /        │
                               │  selectors / media     │
                               └──────────┬─────────────┘
                                          │ Envelope[]
  ┌───────────────┐   LoopRunner.tick()  ▼
  │ StateStore    │◀──────────── IngressQueue → Router → Endpoints (hc/command/file)
  │ atomic JSON   │               │
  │ Outbox        │◀── send ──────┴── IPC /send
  └───────────────┘
```

- **BrowserCdpDriver** (`src/drivers/cdp/`): zero-dependency CDP client over Node ≥22 global WebSocket/fetch; Chrome discovery (`chromePath: auto`), launch with persistent profile on a configured port, screenshot/click/type/key/file-input helpers; does not depend on Puppeteer/Playwright.
- **ChannelAdapter** (`src/adapters/feishu-cdp/`): platform DOM semantics only — login/page detection, conversation matching, scrolling, extraction + normalization, send-with-readback, media upload, screenshots. `capabilities` declares honestly what is supported.
- **LoopRunner** (`src/core/loop-runner.ts`): one per channel. Each tick: `inspect()` → health/alert handling → for each conversation `poll()` → first snapshot sets baseline (no dispatch) → diff by `msgId` → `ingress.accept()` for unseen → state save → heartbeat/status.
- **Ingress** (`src/core/ingress.ts`): records `seenIds` (bounded by `seenMax`) before delivery, skips self messages, applies access filters (`allowedConversations/allowedSenders/requireMention`), matches route (first-match-wins, fan-out endpoints), delivers to endpoints, updates stats.
- **Outbox / send** (`src/core/outbox.ts`, `src/core/send.ts`): idempotency key (`idem:<key>`) or content hash + `dedupeWindowMs`; states `pending → sending → sent|failed`; readback confirmation comes from adapter `send()`; retryable failures retried with backoff; stuck `sending` records recovered on daemon start via `findSelfMessage()`; `maxSendsPerMinute`.
- **StateStore** (`src/core/state-store.ts`): per-channel JSON in `stateDir/state/<channel>.json`, schema version 1, tmp+rename atomic write, corrupt file backed up and reset.
- **IPC / lock** (`src/core/ipc.ts`, `src/core/lock.ts`): CLI `send` talks to the running daemon on `127.0.0.1:<random port>` with a random bearer token saved in `runtime/daemon.json` (0600); a `daemon.lock` prevents two daemons on the same stateDir; adapter page operations are serialized with an internal async mutex.
- **Endpoints / Notifier** (`src/core/endpoints.ts`): `hc` spawns `hc send <target> <formatted>`; `command` passes Envelope JSON via env + stdin; `file` appends JSONL; notifier sends alert/recovery events to `hc`/`stdout`.

## Data layout (`stateDir`, default `~/.channel-loop`)

```
config.yaml
state/<channel>.json      # cursors(seenIds/lastSeen), outbox, alerts, stats
runtime/daemon.json       # pid/port/token (0600, removed on stop)
runtime/status.json       # per-channel health snapshot
logs/daemon.log|.jsonl    # human + structured logs
media/<channel>/          # alert-*/send-*/screenshots (audit)
profiles/<channel>/chrome-profile/   # REAL LOGIN STATE — never commit
locks/daemon.lock
```

## Security model

- No credentials in repo; profiles/state/logs/media git-ignored.
- Access filters and low default send rate; no auto-reply from core.
- Logs redact secret-like keys; message preview truncated to 200 chars (configurable).
- See `SECURITY.md` and `DISCLAIMER.md` (Discord browser automation carries ToS/ban risk; user accepted).
