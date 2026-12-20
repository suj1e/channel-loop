# v0.1 cutover verification record (2026-12-20)

Live cutover from legacy `feishu-login` bridge to channel-loop v0.1 in `~/.channel-loop`.

## Steps executed

1. Old bridge stopped: legacy loop (`bun feishu-loop.mjs`) and legacy Chrome (CDP 9333, `user-data-dir=feishu-login/chrome-profile`) verified gone; old profile/state/log files left untouched as backup.
2. Config created at `~/.channel-loop/config.yaml` (mode 0600): CDP port 9333, explicit Chrome for Testing 157 binary path, profile at `~/.channel-loop/profiles/feishu-main/chrome-profile` (copy of legacy profile with `SingletonLock/Cookie/Socket` removed), conversation `swarm`, text route → `[hc t2n, t33, t34]`, fallback route → `[hc t2n]`, notifier hc t2n + stdout, `stripPrefixes: ["[发飞书]"]`.
3. `doctor` passed all required checks (login ok, conversation `swarm` found, hc binaries present).
4. Daemon started headless via `nohup node dist/cli.js run --config ~/.channel-loop/config.yaml`; baseline recorded (14 historical messages, none dispatched).
5. Outbound test sent through daemon IPC (single approved message): `ok:true`, `msgId=7721332342261844921`, `ts=6:32 PM`, screenshot saved under `media/feishu-main/`; idempotency-key retry returned `deduped:true` with same msgId and did not resend. Next poll recorded the self message as `self_seen` (no routing).
6. Inbound test with a real group message received after cutover: 1 new non-self text message (`msgId=7721333121483869122`) delivered to `hc-leader` (t2n), `hc-game` (t33), `hc-personal` (t34) — all three `endpoint.delivered`; state `messagesIn=1`, `seen=16`.
7. Unified send verified after legacy `t2t` was retired: the reply was sent through the daemon CLI path with `[发飞书]` prefix stripped → `ok:true`, `msgId=7721333575848561652`, screenshot saved; next poll recorded `self_seen`; retry with same idempotency key returned `deduped:true` (no extra send). Global `~/.local/bin` wrappers were later removed by user request; the versioned repo-local entrypoints are now `<repo>/bin/feishu-send` and `<repo>/bin/channel-loop` (resolve repo root from their own path, call `dist/cli.js`, auto-build if `dist/` missing and `node_modules` exists).

## Resulting state

- Daemon: running (Node process), IPC on localhost random port in `runtime/daemon.json`; `status` = ok.
- Chrome: Chrome for Testing 157 on CDP 9333 with new profile; old profile at `~/herdr-worker/feishu-login/chrome-profile` untouched.
- State: cursor baselineDone=true, seen=17, lastSeenId=7721333575848561652; stats `messagesIn=1, sendsOk=2, sendsFailed=0`; outbox `idem:cutover-test-v0.1 = sent` (7721332342261844921) and `idem:cutover-ack-t2t = sent` (7721333575848561652).

## Rollback

1. Stop new daemon: kill the pid in `~/.channel-loop/runtime/daemon.json` (or `pkill -f "dist/cli.js run --config.*channel-loop/config.yaml"`).
2. Stop new Chrome only: verify `lsof -nP -iTCP:9333 -sTCP:LISTEN` points to Chrome with `--user-data-dir=.../.channel-loop/...`, then `kill <pid>`.
3. Restart legacy bridge (old files/state/profile untouched): `bash ~/herdr-worker/feishu-login/start-chrome.sh &` then `cd ~/herdr-worker/feishu-login && bun feishu-loop.mjs`.

## Known residual limitations

- Daemon is a `nohup` process, not a launchd/systemd service yet (`service install` planned v0.1.x); on reboot/terminal cleanup it must be restarted manually.
- `chromePath` in local config is machine-specific (Chrome for Testing 157); system Chrome 158 failed to reuse the copied profile.
- Live image send path was implemented from the legacy verified CDP flow and selector-checked read-only on the shadow DOM, but not exercised with a real group send (only dry-run/text tested live).
- Legacy `feishu-bridge-notes.md` last_seen auto-update is not replicated (notes stay in `feishu-login`).
- Inbound @/reply (`addressed`) detection is not implemented in v0.1; routing currently forwards all non-self messages as configured.
