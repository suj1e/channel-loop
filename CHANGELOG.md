# Changelog

## 0.1.0 (2026-12-20)

- Initial public release: generic browser-CDP loop channel core + Feishu adapter.
- Core: `Envelope`, `ChannelAdapter`/`BrowserCdpDriver`, `LoopRunner` (baseline/dedupe/self-silent/alerts/recovery), `StateStore` (atomic + schema), `Outbox` (idempotency key, 15s content dedupe, readback, retry, stuck recovery), router/identity mapping, endpoints (`hc`, `command`, `file`), notifiers (`hc`, `stdout`), IPC (`127.0.0.1` + bearer token), PID lock, `doctor`/`status`/`state show`/`logs`.
- Feishu adapter (`feishu-cdp`): persistent Chrome profile auto-launch, login/page detection with screenshots, conversation lookup, DOM extraction with sender fallback, send with input verification + readback + Enter fallback, image/media send via file-chooser intercept + `DOM.setFileInputFiles`.
- Tests: 47 tests covering loop runner, outbox/send, state store, router, config, ingress, feishu parse fixtures, endpoints, IPC, lock, adapter contract.
