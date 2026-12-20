# Contributing

Thanks for helping channel-loop! Scope reminder: **browser + real logged-in account via CDP only** — PRs adding bot-token/official-gateway drivers are out of scope (see README Non-goals).

## Development

```bash
npm install
npm test
npm run typecheck
npm run lint
npm run build
```

## Adding a browser channel adapter (e.g. discord-cdp)

1. Implement `ChannelAdapter` (`src/core/types.ts`): `init`, `inspect`, `poll`, `send`, optional `findSelfMessage` / `checkConversation`, `close`.
2. Put DOM knowledge in `src/adapters/<platform>-cdp/`:
   - `selectors.ts` (centralized, overridable via `channel.selectors`)
   - `parse.ts` (pure `normalizeRawMessages` for tests + page extraction script)
   - `page.ts` (pageInfo/ensureConversation/scroll/send/readback/media)
   - `adapter.ts` (glue to `BrowserCdpDriver`, error codes/health)
3. Reuse `BrowserCdpDriver` (`src/drivers/cdp/`); do not add Puppeteer/Playwright or bot SDKs.
4. Add DOM fixtures under `tests/fixtures/<platform>-dom/` and pure-function tests; run the adapter contract tests (`tests/contract/adapter-contract.ts`).
5. Add `config/<platform>-cdp.example.yaml` (placeholders only) and docs.

## Style & tests

- TypeScript ESM, Node ≥22, core runtime deps limited to `yaml` + `zod`.
- Every PR should keep `npm test`, `npm run typecheck`, `npm run lint`, `npm run build` green.
- Never include real tokens, cookies, tenant URLs, phone numbers, group names or chat content in code/tests/fixtures/docs.
