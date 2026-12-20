import type { Envelope, MessageType, PollConversationConfig } from "../../core/types.js";

export interface RawFeishuMessage {
  id: string;
  self: boolean;
  sender?: string;
  time?: string;
  content?: string;
  type?: string;
}

export function buildExtractScript(selectors: Record<string, string>): string {
  const s = JSON.stringify(selectors);
  return `(() => {
    const S = ${s};
    const wrappers = [...document.querySelectorAll(S.messageWrapper)];
    const out = [];
    const seen = new Set();
    for (const w of wrappers) {
      const m = w.querySelector(S.messageItem);
      if (!m) continue;
      const cls = String(m.className || '');
      if (cls.includes('system-text-background')) continue;
      const id = w.getAttribute('data-id') || m.id || '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const contentEl = m.querySelector(S.messageContent);
      let content = (contentEl ? (contentEl.innerText || contentEl.textContent || '') : '').replace(/\\u200b/g, '').trim();
      if (!content) {
        const lines = (m.innerText || '').split('\\n').map((line) => line.replace(/\\u200b/g, '').trim()).filter(Boolean);
        content = lines.slice(2).join('\\n') || lines.slice(1).join('\\n') || '';
      }
      const parts = cls.split(/\\s+/);
      const type = parts.includes('text-message') ? 'text'
        : (parts.includes('card-message') ? 'card'
          : (parts.find((t) => t.endsWith('-message')) || 'unknown'));
      const isSelf = parts.includes('message-self');
      const senderEl = m.querySelector(S.senderName);
      const sender = senderEl ? (senderEl.textContent || '').trim() : '';
      const timeEl = m.querySelector(S.timestamp);
      const time = timeEl ? (timeEl.textContent || '').trim() : '';
      out.push({ id, self: isSelf, sender, time, content, type });
    }
    return JSON.stringify(out);
  })()`;
}

export function mapFeishuType(rawType: string | undefined): MessageType {
  const t = String(rawType ?? "").toLowerCase();
  if (t === "text" || t.includes("text")) return "text";
  if (t.includes("card")) return "card";
  if (t.includes("img") || t.includes("image") || t.includes("picture")) return "image";
  if (t.includes("file") || t.includes("media")) return "file";
  if (t.includes("audio") || t.includes("voice")) return "audio";
  if (t.includes("system")) return "system";
  return "unknown";
}

export interface NormalizeOptions {
  channel: string;
  now?: string;
  senderNameFallback?: boolean;
}

export function normalizeRawMessages(
  raw: RawFeishuMessage[],
  conv: PollConversationConfig,
  opts: NormalizeOptions,
): Envelope[] {
  const now = opts.now ?? new Date().toISOString();
  const fallbackEnabled = opts.senderNameFallback ?? true;
  const seen = new Set<string>();
  const out: Envelope[] = [];
  let lastSelfSender = "";
  let lastOtherSender = "";
  for (const m of raw) {
    if (!m || !m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    const isSelf = !!m.self;
    let sender = (m.sender ?? "").trim();
    if (sender) {
      if (isSelf) lastSelfSender = sender;
      else lastOtherSender = sender;
    } else if (fallbackEnabled) {
      sender = isSelf ? lastSelfSender : lastOtherSender;
    }
    const type = mapFeishuType(m.type);
    const env: Envelope = {
      key: `${opts.channel}:${m.id}`,
      channel: opts.channel,
      platform: "feishu",
      driver: "browser-cdp",
      conversation: {
        id: conv.id,
        name: conv.match.name ?? conv.id,
        type: conv.match.type ?? "group",
      },
      sender: {
        name: sender || "未知",
        isSelf,
        kind: isSelf ? "agent" : "human",
      },
      msgId: m.id,
      text: m.content ?? "",
      media: [],
      type,
      ...(m.time ? { ts: m.time } : {}),
      receivedAt: now,
    };
    out.push(env);
  }
  return out;
}
