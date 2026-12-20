# v0.1 shadow verification (read-only, no group messages sent)

- Date: 2026-12-20
- Goal: verify the new `channel-loop` core + `feishu-cdp` adapter against the live `swarm` group using an **independent Chrome profile copy, independent CDP port (9344), independent state dir**, with a `file` endpoint only — old bridge (`feishu-login`) and group untouched, **no messages sent**.

## Setup

- Copied `~/herdr-worker/feishu-login/chrome-profile` → `.shadow/chrome-profile` (589 MB); removed `SingletonLock/Cookie/Socket`.
- Chrome binary/version: Chrome for Testing 157.0.8103.78 (same binary as the original profile; an attempt with system Chrome 158 failed login on the copied profile and was discarded/re-copied).
- Port 9344, `headless=true`, stateDir `.shadow/state`, endpoint `file` → `.shadow/received.jsonl`, notifier stdout only.
- No `run` daemon was left running beyond the test window; no real `send` was executed.

## Results

| Check | Result |
|---|---|
| `doctor` (config, stateDir, chrome, CDP, login, conversation, state, endpoint) | all required checks ✓; `conversation:swarm` found |
| Baseline (`run --once`) | `baseline count=14 lastSeenId=7721330661046373321`; received file not created (history not dispatched) |
| Shadow daemon ~75s (15s poll) | loop.start / heartbeat / graceful SIGTERM stop; 0 new group messages in window (old bridge also saw none) |
| New message + dedupe (deterministic, synthetic DOM) | Injected a cloned non-self message wrapper with `data-id=shadowsim-1797762515` into the **shadow browser DOM only**; `run --once` delivered exactly 1 Envelope to `received.jsonl` (`sender=苏杰`, `isSelf=false`); immediate rerun delivered 0 (seen dedupe); removing the synthetic node and rerunning delivered 0 |
| State persistence | `state/state/feishu-shadow.json`: `schemaVersion=1`, cursor `baselineDone=true`, `seen=15`, alert/outbox empty; daemon.json removed after stop |
| Dry-run send | `send --text "[发飞书]shadow dry run only" --dry-run --json` → `ok:true, dryRun:true, content:"shadow dry run only"` (prefix stripped, no send/state change) |
| Send without daemon (no `--direct`) | refused with clear error, exit 1; no CDP action, no message sent |

## Not verified here (needs explicit approval / test group)

- Real non-synthetic incoming message (group was quiet during the 75s window).
- Live text send and readback against the group (blocked by instruction: no group disturbance without asking).
- Live image send via `DOM.setFileInputFiles` (selectors inspected read-only on shadow DOM: attach button `.toolbar-item-more-button`, menu item label `Image & Video` / `Local File`, send button `[class*="send__button"]`; upload modal confirm button selector remains to be verified on a real send).
- Discord adapter (planned v0.2; selectors untested).
- Login-expiry recovery flow (only alert-on-login_lost code path is unit-tested; not triggered live).
