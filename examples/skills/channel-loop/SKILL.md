# channel-loop agent skill (template)

Use this skill when you are woken by a message from channel-loop (via `hc send` or a `command` endpoint) and need to reply to the IM conversation.

## When to reply

- Reply only when the user explicitly asks or mentions you; for group messages that were only forwarded for awareness, stay silent.
- Never send more than one reply per incoming `msg_id`; use `--idempotency-key reply:<msg_id>`.
- Prefer concise plain text; channels render markdown partially.

## How to reply

```bash
channel-loop send --channel feishu-main --to swarm \
  --text "your reply" \
  --idempotency-key reply:<incoming_msg_id> --json
```

- Attach an image/file: add `--media /abs/path/pic.png`.
- Long text: pipe with `--stdin` or `--file`.
- Dry run (no send): add `--dry-run --json`.
- Check the JSON: `{"ok":true,"msgId":"...","deduped":false}`; on failure `error.code` tells you whether it is retryable (e.g. `send_not_confirmed`/`cdp_timeout` retryable; `login_lost`/`conversation_not_found`/`invalid_input` not).
- Prefix `[发飞书]` is stripped if configured (`input.stripPrefixes`), so legacy commands like `[发飞书]...` still work.

## What not to do

- Do not call `channel-loop send` unless you actually intend to post to the group.
- Do not loop/auto-reply to your own messages (channel-loop already ignores self messages).
- Do not edit `state/` files directly; use CLI `status`, `state show`, `logs`.
