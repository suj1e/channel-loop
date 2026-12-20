# Testing

## Automated (run locally/CI)

```bash
npm test          # vitest run
npm run typecheck # tsc --noEmit
npm run lint      # biome check src tests
npm run build     # tsup -> dist/cli.js
```

Coverage (47 tests at v0.1):
- `tests/core/loop-runner.test.ts` — baseline/no-history, new message dispatch, self-silent, dedupe, restart resume, login/page alert once + recovered, fan-out routes (FakeAdapter).
- `tests/core/outbox.test.ts` — idempotency key, 15s content dedupe, retries, non-retryable failure, dry-run, rate limit, stuck-send recovery via readback.
- `tests/core/state-store.test.ts` — fresh/round-trip/atomic temp cleanup/corrupt backup.
- `tests/core/router.test.ts`, `ingress.test.ts`, `config.test.ts`, `endpoints.test.ts`, `ipc.test.ts`, `lock.test.ts`.
- `tests/adapters/feishu/parse.test.ts` — fixtures for text/self/consecutive sender fallback/mixed types/duplicate ids; extraction script sanity.
- `tests/contract/adapter-contract.ts` — shared adapter contract hook.

## Real-browser manual e2e checklist (use a test account/profile/group; never in CI)

1. Fresh profile: `doctor` reports login_lost with screenshot; after logging in once, `doctor` reports ok + conversation found.
2. Baseline: first `run --once` logs `baseline count=N` and does not deliver history.
3. New message: a message from the other account triggers one delivery to configured endpoint; self messages logged as `self_seen` and not routed.
4. Dedupe: rerun `--once` with unchanged DOM → no duplicate delivery; same msgId appears once in state `seenIds`.
5. Text send: `channel-loop send --text ... --json` returns real `msgId`; message appears once in DOM; 15s repeat returns `deduped:true`.
6. Idempotency key: same `--idempotency-key` twice → one message.
7. Image send: `--media pic.png` → image appears, returns msgId (verify selectors if Feishu UI/locale changes; configurable via `channel.selectors`).
8. Restart/resume: stop daemon, send a new message while stopped, restart → delivered once, old messages not replayed.
9. Alerts: simulate login loss (invalid profile) → one alert + screenshot; recover → one recovered notification; restart does not re-alert.
10. Daemon lock: second `run` refuses; stale lock is replaced; SIGTERM cleans daemon.json/lock.
11. IPC send serialization: concurrent sends do not interleave typing/clicks.
