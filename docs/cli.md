# CLI reference

Global option `--config <path>` (default `$CHANNEL_LOOP_CONFIG` or `~/.channel-loop/config.yaml`). `--json` prints machine-readable JSON on stdout. Exit codes: 0 ok, 1 failure, 2 usage.

## `init [--state-dir <dir>] [--force]`
Creates state subdirs, writes `config.yaml` from the template (placeholder tenant URL).

## `doctor [--channel <id>] [--json]`
Checks: Node ≥22, config load/validation, stateDir writable, Chrome binary (if CDP down), adapter `inspect()` (launches Chrome if `autoLaunch`, checks login/page/selectors), each conversation lookup (`checkConversation`), state schema, endpoint binaries/paths. Exit 1 if any required check fails. Warning checks (`!`) do not fail.

## `run [--channel <id>] [--once]`
Starts daemon: acquires `locks/daemon.lock`, writes `runtime/daemon.json`, starts IPC on `127.0.0.1:<random>` (bearer token), runs LoopRunner per channel concurrently. `--once` runs a single tick and exits (no lock/daemon.json; ideal for cron/shadow checks). SIGINT/SIGTERM stops gracefully, closes adapters, removes daemon.json/lock.

## `status [--json]`
Shows whether daemon is running (pid/port) and per-channel health/stats from `runtime/status.json`.

## `send --channel <id> --to <conversation> [--text ... | --stdin | --file <path>] [--media <path>]... [--idempotency-key <k>] [--dry-run] [--direct] [--json]`
- Strips `input.stripPrefixes` (default `[发飞书]`), trims text.
- `--dry-run`: validates and returns preview; no IPC/browser/state change.
- Default: forwards to running daemon via IPC (daemon serializes page access).
- `--direct`: bypass daemon (connect adapter in-process); use when daemon is not running.
- Idempotency: explicit key wins; otherwise `sha256(channel|conversation|norm(text)|media)` within `dedupeWindowMs`.
- Result: `{ok, channel, conversation, msgId?, ts?, screenshot?, deduped?, attempts, error?{code,message,retryable}}`.

## `channels list [--json]`
Lists configured channels/conversations (never prints tokens).

## `state show [--channel <id>] [--json]`
Summarizes cursors (`baselineDone`, seen count, lastSeenId), stats, active alerts, recent outbox.

## `logs [--lines N] [--follow]`
Prints/tails `logs/daemon.log`.
