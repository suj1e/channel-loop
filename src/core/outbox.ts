import crypto from "node:crypto";
import type { AdapterState, OutboundMessage, OutboxRecord } from "./types.js";

export const OUTBOX_MAX = 200;
export const SENDING_TIMEOUT_MS = 60_000;

export function normText(s: string | undefined): string {
  return String(s ?? "")
    .replace(/\u200b/g, "")
    .replace(/\r/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function sha16(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex").slice(0, 16);
}

export function computeHash(msg: Pick<OutboundMessage, "channel" | "conversation" | "text" | "media">): string {
  const media = (msg.media ?? []).map((m) => `${m.kind}:${m.name ?? m.path}`).join(",");
  return sha16([msg.channel, msg.conversation, normText(msg.text), media].join("|"));
}

export interface PrepareResult {
  action: "send" | "dedupe";
  record?: OutboxRecord;
  existing?: OutboxRecord;
  hash: string;
}

export function findDedupe(
  state: AdapterState,
  msg: OutboundMessage,
  hash: string,
  dedupeWindowMs: number,
  now: number,
): OutboxRecord | undefined {
  const idemKey = msg.idempotencyKey ? `idem:${msg.idempotencyKey}` : undefined;
  for (let i = state.outbox.length - 1; i >= 0; i--) {
    const rec = state.outbox[i];
    if (rec.state !== "sent") continue;
    if (idemKey && rec.key === idemKey) return rec;
    if (rec.hash === hash) {
      const t = Date.parse(rec.updatedAt || rec.createdAt);
      if (Number.isFinite(t) && now - t < dedupeWindowMs) return rec;
    }
  }
  return undefined;
}

export function prepareOutbox(
  state: AdapterState,
  msg: OutboundMessage,
  opts: { dedupeWindowMs: number; now?: number },
): PrepareResult {
  const now = opts.now ?? Date.now();
  const hash = computeHash(msg);
  const existing = findDedupe(state, msg, hash, opts.dedupeWindowMs, now);
  if (existing) {
    return { action: "dedupe", existing, hash };
  }
  const key = msg.idempotencyKey ? `idem:${msg.idempotencyKey}` : `auto:${hash}:${now}`;
  const iso = new Date(now).toISOString();
  const record: OutboxRecord = {
    key,
    hash,
    channel: msg.channel,
    conversation: msg.conversation,
    textPreview: normText(msg.text).slice(0, 120),
    media: (msg.media ?? []).map((m) => m.path),
    state: "pending",
    attempts: 0,
    createdAt: iso,
    updatedAt: iso,
    ...(msg.idempotencyKey ? { explicitKey: true } : {}),
  };
  state.outbox.push(record);
  if (state.outbox.length > OUTBOX_MAX) {
    state.outbox.splice(0, state.outbox.length - OUTBOX_MAX);
  }
  return { action: "send", record, hash };
}

export function markSending(record: OutboxRecord): void {
  record.state = "sending";
  record.attempts += 1;
  record.updatedAt = new Date().toISOString();
}

export function markSent(record: OutboxRecord, result: { msgId?: string; ts?: string; screenshot?: string }): void {
  record.state = "sent";
  record.msgId = result.msgId;
  record.ts = result.ts;
  if (result.screenshot) record.screenshot = result.screenshot;
  record.lastError = undefined;
  record.updatedAt = new Date().toISOString();
}

export function markFailed(record: OutboxRecord, error: { code: string; message: string }): void {
  record.state = "failed";
  record.lastError = `${error.code}: ${error.message}`.slice(0, 300);
  record.updatedAt = new Date().toISOString();
}

export function stuckRecords(state: AdapterState, now = Date.now(), timeoutMs = SENDING_TIMEOUT_MS): OutboxRecord[] {
  return state.outbox.filter((r) => {
    if (r.state !== "sending") return false;
    const t = Date.parse(r.updatedAt);
    return !Number.isFinite(t) || now - t > timeoutMs;
  });
}
