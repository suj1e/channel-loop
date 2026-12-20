import { errorCode, errorMessage, isRetryable, sleep } from "./errors.js";
import { markFailed, markSending, markSent, normText, prepareOutbox, stuckRecords } from "./outbox.js";
import type { StateStore } from "./state-store.js";
import type {
  AdapterState,
  AppConfig,
  ChannelAdapter,
  ChannelConfig,
  Logger,
  OutboundMessage,
  SendResult,
} from "./types.js";

export interface SendDeps {
  adapter: ChannelAdapter;
  stateStore: StateStore;
  state: AdapterState;
  channelConfig: ChannelConfig;
  config: AppConfig;
  logger: Logger;
  maxRetries?: number;
  retryDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

function validateMessage(msg: OutboundMessage): string | null {
  const text = normText(msg.text);
  const media = msg.media ?? [];
  if (!text && media.length === 0) return "empty message: provide --text, --file/--stdin, or --media";
  for (const m of media) {
    if (!m.path) return "media item missing path";
  }
  return null;
}

export async function recoverStuckOutbox(deps: SendDeps): Promise<number> {
  const stuck = stuckRecords(deps.state);
  if (stuck.length === 0) return 0;
  let recovered = 0;
  for (const rec of stuck) {
    let found: { msgId: string; ts?: string } | null = null;
    if (rec.textPreview && deps.adapter.findSelfMessage) {
      try {
        found = await deps.adapter.findSelfMessage(rec.conversation, rec.textPreview);
      } catch (e) {
        deps.logger.warn("outbox.recovery_readback_failed", {
          key: rec.key,
          detail: errorMessage(e),
        });
      }
    }
    if (found) {
      markSent(rec, found);
      deps.state.stats.sendsOk += 1;
      deps.logger.info("outbox.recovered_sent", { key: rec.key, msgId: found.msgId });
      recovered += 1;
    } else {
      markFailed(rec, { code: "interrupted", message: "send interrupted; readback not found" });
      deps.logger.warn("outbox.recovered_failed", { key: rec.key });
    }
  }
  deps.stateStore.save(deps.state);
  return recovered;
}

export async function sendWithOutbox(deps: SendDeps, msg: OutboundMessage): Promise<SendResult> {
  const { state, stateStore, config, logger, adapter } = deps;
  const maxRetries = deps.maxRetries ?? 2;
  const retryDelayMs = deps.retryDelayMs ?? 500;
  const sleepFn = deps.sleepFn ?? sleep;

  const invalid = validateMessage(msg);
  if (invalid) {
    return {
      ok: false,
      channel: msg.channel,
      conversation: msg.conversation,
      attempts: 0,
      error: { code: "invalid_input", message: invalid, retryable: false },
    };
  }

  if (msg.dryRun) {
    return {
      ok: true,
      channel: msg.channel,
      conversation: msg.conversation,
      dryRun: true,
      content: normText(msg.text),
      attempts: 0,
    };
  }

  // Rate limit (sends in the last 60s)
  const limit = config.access.maxSendsPerMinute;
  if (limit > 0) {
    const cutoff = Date.now() - 60_000;
    const recent = state.outbox.filter(
      (r) => r.state === "sent" && r.conversation === msg.conversation && Date.parse(r.updatedAt) >= cutoff,
    ).length;
    if (recent >= limit) {
      return {
        ok: false,
        channel: msg.channel,
        conversation: msg.conversation,
        attempts: 0,
        error: {
          code: "rate_limited",
          message: `maxSendsPerMinute=${limit} reached for ${msg.conversation}`,
          retryable: true,
        },
      };
    }
  }

  const prepared = prepareOutbox(state, msg, { dedupeWindowMs: config.dedupeWindowMs });
  if (prepared.action === "dedupe" && prepared.existing) {
    const existing = prepared.existing;
    logger.info("send.deduped", {
      channel: msg.channel,
      conversation: msg.conversation,
      key: existing.key,
      msgId: existing.msgId,
    });
    return {
      ok: true,
      channel: msg.channel,
      conversation: msg.conversation,
      ...(existing.msgId ? { msgId: existing.msgId } : {}),
      ...(existing.ts ? { ts: existing.ts } : {}),
      ...(existing.screenshot ? { screenshot: existing.screenshot } : {}),
      deduped: true,
      attempts: 0,
    };
  }
  const record = prepared.record!;
  stateStore.save(state);

  let attempts = 0;
  let lastError: { code: string; message: string; retryable: boolean } | undefined;
  while (attempts <= maxRetries) {
    attempts += 1;
    markSending(record);
    stateStore.save(state);
    try {
      const res = await adapter.send(msg);
      if (res.ok) {
        markSent(record, { msgId: res.msgId, ts: res.ts, screenshot: res.screenshot });
        state.stats.sendsOk += 1;
        stateStore.save(state);
        logger.info("send.ok", {
          channel: msg.channel,
          conversation: msg.conversation,
          msgId: res.msgId,
          attempts,
          deduped: !!res.deduped,
        });
        return { ...res, attempts };
      }
      const err = res.error ?? { code: "send_failed", message: "adapter returned ok=false", retryable: true };
      lastError = err;
      if (!err.retryable || attempts > maxRetries) break;
    } catch (e) {
      lastError = { code: errorCode(e), message: errorMessage(e), retryable: isRetryable(e) };
      if (!lastError.retryable || attempts > maxRetries) break;
    }
    logger.warn("send.retry", {
      channel: msg.channel,
      conversation: msg.conversation,
      attempt: attempts,
      code: lastError.code,
      message: lastError.message.slice(0, 200),
    });
    await sleepFn(retryDelayMs * attempts);
  }

  const err = lastError ?? { code: "send_failed", message: "unknown send failure", retryable: false };
  markFailed(record, err);
  state.stats.sendsFailed += 1;
  stateStore.save(state);
  logger.error("send.failed", `${err.code}: ${err.message}`, {
    channel: msg.channel,
    conversation: msg.conversation,
    attempts,
    retryable: err.retryable,
  });
  return {
    ok: false,
    channel: msg.channel,
    conversation: msg.conversation,
    attempts,
    error: err,
  };
}
