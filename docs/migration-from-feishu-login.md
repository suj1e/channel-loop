# Migrating from the legacy `feishu-login` bridge

The legacy bridge (`~/herdr-worker/feishu-login`: `feishu-loop.mjs`, `lib-feishu.mjs`, `lib-cdp.mjs`, `send-feishu.mjs`, `start-chrome.sh`) remains untouched while channel-loop is verified. Recommended cutover flow:

## 1. Parallel verification (no impact on the live bridge)

- Use a separate `stateDir` (e.g. a shadow config) and a **copied** Chrome profile; use a different CDP port (e.g. 9344) and a read-only `file` endpoint (no hc/group sends).
- Remove copied lock artifacts: `SingletonLock`, `SingletonCookie`, `SingletonSocket`.
- Use the **same Chrome binary/version** that created the profile (e.g. Chrome for Testing 157) via `chromePath`; a different Chrome major version may rewrite the profile or lose the session. See `docs/verification-shadow.md` for the v0.1 run.
- Verify: `doctor` ok, baseline count matches, synthetic/new message delivered once, dedupe on rerun, dry-run send validation. Do not send real messages during shadow verification.

## 2. Cutover (when the user/leader approves)

1. Note old processes to stop:
   - old loop: `bun .../feishu-login/feishu-loop.mjs` (pid found by `ps aux | grep feishu-loop.mjs`)
   - old Chrome on port 9333 (pid from `lsof -nP -iTCP:9333 -sTCP:LISTEN`; ensure it is the bridge Chrome, not another app)
   - do **not** kill unrelated user apps/Chrome profiles.
2. Keep the old profile: either copy `feishu-login/chrome-profile` to `stateDir/profiles/feishu-main/chrome-profile` (remove Singleton* files) or configure the new channel's `profileDir` to use the original profile **after** old Chrome is stopped. Keep a backup copy.
3. Configure `~/.channel-loop/config.yaml`: real tenant URL, conversation name (`swarm`), same routes/hc targets as old `discussion_worker`, notifiers.
4. Start new daemon: `channel-loop run --config ~/.channel-loop/config.yaml` (or `nohup`/tmux; verify `channel-loop doctor` first).
5. Verify: `channel-loop status` shows running/ok; next group message is delivered with a single `hc send`; `state show` cursor advances; send one explicitly approved test message (or wait for next required reply). Confirm no duplicate alerts.
6. Decommission old bridge scripts/services only after confirmation. Old business logs/notes stay in `feishu-login`.

## Mapping old → new

| Old (`feishu-login`) | New (`channel-loop`) |
|---|---|
| `lib-cdp.mjs` | `src/drivers/cdp/client.ts` |
| `start-chrome.sh` | `src/drivers/cdp/chrome.ts` (cross-platform, config-driven) |
| `lib-feishu.mjs` selectors/extract/ensureSwarm/send helpers | `src/adapters/feishu-cdp/{selectors,parse,page}.ts` |
| `feishu-loop.mjs` loop | `src/core/loop-runner.ts` |
| `send-feishu.mjs` send pipeline | `src/core/send.ts` + `outbox.ts` + `src/adapters/feishu-cdp/adapter.ts` |
| `state` JSON / outbox / notes | `StateStore` + `Outbox` (`state/<channel>.json`); notes hook not built-in |
| `hc send t2n` / `discussion_worker` terminals | `endpoints[]` + `routes[]` config |
| `[发飞书]` prefix / 15s dedupe / readback | CLI `input.stripPrefixes` / outbox dedupe / adapter readback |
| alerts via hc | `notifiers[]` (`login_lost`, `page_changed`, `disconnected`, `recovered`, `send_failed`) |
