# Agent integration contract

## Inbound: IM → agent

Every new non-self message is normalized into an `Envelope` (see `src/core/types.ts`):

```json
{
  "key": "feishu-main:7721321087723637728",
  "channel": "feishu-main",
  "platform": "feishu",
  "driver": "browser-cdp",
  "conversation": { "id": "swarm", "name": "swarm", "type": "group" },
  "sender": { "name": "苏杰", "isSelf": false, "kind": "human" },
  "msgId": "7721321087723637728",
  "text": "godot能mcp或者啥的吗",
  "media": [],
  "type": "text",
  "ts": "5:49 PM",
  "receivedAt": "2026-12-20T09:49:30.000Z"
}
```

### hc endpoint (backward compatible with the old Feishu bridge)

Spawns `hc send <target> <formatted text>` (30s timeout). Default format can be overridden; the shipped example keeps the legacy style:

```
【{conversationName}群消息】群：{conversationName} | 发送人：{sender}（对方） | 时间：{ts} | 原文：{text} | msg_id={msgId} | 检测时间：{receivedAt}
```

Placeholders: `{channel} {platform} {conversationId} {conversationName} {conversationType} {sender} {ts} {text} {msgId} {receivedAt} {type}`. `maxChars` truncates with a note; `oneLine` converts newlines to ` ⏎ `.

Fan-out example (equivalent to old `discussion_worker`): route text messages to `[hc-leader, hc-game, hc-personal]`, fallback all messages to `[hc-leader]`.

### command endpoint (pi / any runtime)

Spawns `command` + `args`; Envelope JSON is passed both in env `CHANNEL_LOOP_ENVELOPE` and on stdin. Exit code 0 = delivered.

### file endpoint

Appends one JSON line per Envelope to `path` (testing, shadow verification, async consumers).

## Outbound: agent → IM (replaces legacy `hc send t2t [发飞书]`)

The legacy bridge worker/terminal (`t2t`) has been retired. Use one of:

```bash
# Repo-local scripts (versioned with the repo; no global install / no ~/.local/bin wrappers)
<repo>/bin/feishu-send "消息内容"
echo "消息内容" | <repo>/bin/feishu-send
<repo>/bin/feishu-send --dry-run --text "先演练" --json

# Equivalent CLI via repo-local entrypoint (resolves its own repo root and auto-builds dist if missing)
<repo>/bin/channel-loop send --text "消息内容"
<repo>/bin/channel-loop send --channel feishu-main --to swarm --text "reply" \
  --idempotency-key reply:7721321087723637728 --json
<repo>/bin/channel-loop send --text "带图" --media /abs/pic.png --json
# Or directly: node <repo>/dist/cli.js send --text "..."
```

`bin/feishu-send` and `bin/channel-loop` resolve the repository root from their own path, so they work from any cwd and on any machine after `git clone && npm ci && npm run build` (auto-build if `node_modules` exists).

- `[发飞书]` prefix: `input.stripPrefixes` includes `[发飞书]`, so `feishu-send "[发飞书]内容"` sends `内容` (prefix stripped before validation/send; no duplicate). Legacy-style commands keep working.
- Outbound always goes through daemon IPC → Outbox (`idem:<key>` idempotency, 15s content dedupe, retry, stuck recovery) → Feishu input verification → DOM readback of the new self message → returns `msgId` + screenshot. Sending fails safely if the daemon is not running (`--direct` bypasses IPC only for debugging).

- Recommended idempotency: `reply:<incoming msgId>` so a trigger produces at most one reply.
- Images/files: `--media /abs/path.png`.
- Exit 0 + `{ok:true, msgId}`; failures return `{ok:false, error:{code,message,retryable}}`.
- Retryable codes: `cdp_timeout`, `cdp_unreachable`, `send_not_confirmed`, `media_send_not_confirmed`, `send_error`. Non-retryable: `login_lost`, `conversation_not_found`, `invalid_input`, `rate_limited` (retry later), `media_not_found`, `input_verify_failed`.
- The core never auto-replies. The legacy `[发飞书]` prefix is stripped when configured.

See `examples/skills/channel-loop/SKILL.md` for an agent skill template.
