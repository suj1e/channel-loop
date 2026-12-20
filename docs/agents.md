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

## Outbound: agent → IM

```bash
channel-loop send --channel feishu-main --to swarm --text "reply" \
  --idempotency-key reply:7721321087723637728 --json
```

- Recommended idempotency: `reply:<incoming msgId>` so a trigger produces at most one reply.
- Images/files: `--media /abs/path.png`.
- Exit 0 + `{ok:true, msgId}`; failures return `{ok:false, error:{code,message,retryable}}`.
- Retryable codes: `cdp_timeout`, `cdp_unreachable`, `send_not_confirmed`, `media_send_not_confirmed`, `send_error`. Non-retryable: `login_lost`, `conversation_not_found`, `invalid_input`, `rate_limited` (retry later), `media_not_found`, `input_verify_failed`.
- The core never auto-replies. The legacy `[发飞书]` prefix is stripped when configured.

See `examples/skills/channel-loop/SKILL.md` for an agent skill template.
