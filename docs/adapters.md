# Writing a browser channel adapter

Scope: all adapters are **browser + real logged-in account + CDP** (`driver: browser-cdp`). No bot-token/gateway adapters.

## Steps

1. Create `src/adapters/<name>-cdp/`:
   - `selectors.ts`: all CSS selectors/text patterns in one map with per-channel `selectors` overrides.
   - `parse.ts`: page extraction script builder + pure `normalizeRawMessages(raw, conv, opts)` returning `Envelope[]`. Prefer platform message ids as `msgId` (Feishu `data-id`, Discord message id from `li#chat-messages-*`).
   - `page.ts`: `pageInfo`, `ensureConversation`, `scrollToBottom`, `extractRaw`, editor/composer helpers, send text with readback, send media via file-chooser intercept + `DOM.setFileInputFiles`.
   - `adapter.ts`: implement `ChannelAdapter` using `CdpDriver` (`src/drivers/cdp/driver.ts`), wrap page operations in an `AsyncMutex`, return `HealthReport` (`ok`/`login_lost`/`page_changed`/`disconnected`) and `SendResult`; throw `ChannelError(code, message, {retryable})`.
2. Register the platform in `createAdapter()` (`src/core/daemon.ts`).
3. Add fixtures under `tests/fixtures/<name>-dom/` and pure-function tests; run the contract test helper in `tests/contract/adapter-contract.ts`.
4. Add `config/<name>-cdp.example.yaml` with placeholders only, and document selectors/known gaps.
5. Keep DOM selectors centralized and prefer stable `id`/`aria-*`/`data-*` attributes over CSS-module hashes.

## Capabilities

Declare honestly: `textIn/textOut/mediaIn/mediaOut/edit/delete/threads/reactions/readReceipt/multiConversation`. E.g. v0.1 Feishu: `mediaIn:false` (inbound images keep type only), `threads:false`, `readReceipt:true`.

## Discord (planned v0.2)

Design and candidate selectors (from MIT `Giathinh1234/bty`, untested here) are in `docs/design.md` §6: `[data-list-id="chat-messages"]`, `li[id^="chat-messages-"]`, `[id^="message-username-"] [data-text]`, `[id^="message-content-"]`, `time[datetime]`, composer `form div[contenteditable="true"][role="textbox"]` / `[data-slate-editor="true"]`, `Emulation.setFocusEmulationEnabled` + `Input.insertText`, Enter to send, hidden file input for uploads. Verify against a live logged-in Discord web session before shipping.
