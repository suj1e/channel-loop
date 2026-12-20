import fs from "node:fs";
import path from "node:path";
import { ChannelError, sleep } from "../../core/errors.js";
import type { AdapterContext, CdpPage, ChannelConfig, PollConversationConfig } from "../../core/types.js";
import { type RawFeishuMessage, buildExtractScript } from "./parse.js";
import { mergeSelectors } from "./selectors.js";

export function norm(s: unknown): string {
  return String(s ?? "")
    .replace(/\u200b/g, "")
    .replace(/\r/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export interface FeishuPageInfo {
  url: string;
  title: string;
  hasFeed: number;
  hasEditor: boolean;
  loginForm: boolean;
  chatName: string;
  placeholder: string;
  bodyHead: string;
}

export interface EnsureConversationResult {
  ok: boolean;
  reason?: string;
  candidates?: string[];
  alreadyOpen?: boolean;
}

export class FeishuPage {
  private readonly page: CdpPage;
  private readonly selectors: Record<string, string>;
  private readonly channelId: string;
  private readonly mediaDir: string;
  private pendingChooserOff: (() => void) | null = null;

  constructor(page: CdpPage, channel: ChannelConfig, ctx: AdapterContext) {
    this.page = page;
    this.selectors = mergeSelectors(channel.selectors);
    this.channelId = channel.id;
    this.mediaDir = ctx.mediaDir;
  }

  get rawPage(): CdpPage {
    return this.page;
  }

  async pageInfo(): Promise<FeishuPageInfo> {
    const S = JSON.stringify(this.selectors);
    const raw = await this.page.evaluate<string>(`(() => {
      const S = ${S};
      const txt = document.body ? document.body.innerText : '';
      const nameEl = document.querySelector(S.chatName);
      const ph = document.querySelector(S.placeholder);
      return JSON.stringify({
        url: location.href,
        title: document.title,
        hasFeed: document.querySelectorAll(S.feedCard).length,
        hasEditor: !!document.querySelector(S.editor),
        loginForm: !!document.querySelector(S.loginForm),
        chatName: (nameEl && nameEl.textContent || '').trim(),
        placeholder: (ph && ph.textContent || '').trim(),
        bodyHead: txt.slice(0, 180)
      });
    })()`);
    return JSON.parse(raw) as FeishuPageInfo;
  }

  async ensureConversation(conv: PollConversationConfig): Promise<EnsureConversationResult> {
    const S = JSON.stringify(this.selectors);
    const wantName = conv.match.name ?? "";
    const checkCurrent = async () =>
      JSON.parse(
        await this.page.evaluate<string>(`(() => {
          const S = ${S};
          const nameEl = document.querySelector(S.chatName);
          const ph = document.querySelector(S.placeholder);
          return JSON.stringify({
            chatName: (nameEl && nameEl.textContent || '').trim(),
            placeholder: (ph && ph.textContent || '').trim(),
            hasFeed: document.querySelectorAll(S.feedCard).length,
            msgCount: document.querySelectorAll(S.messageWrapper).length
          });
        })()`),
      ) as { chatName: string; placeholder: string; hasFeed: number; msgCount: number };

    const cur = await checkCurrent();
    if (wantName && (cur.chatName === wantName || cur.placeholder === `Message ${wantName}`)) {
      return { ok: true, alreadyOpen: true };
    }
    if (!wantName) {
      return { ok: false, reason: "no-conversation-name" };
    }
    if (cur.hasFeed === 0) return { ok: false, reason: "no-feed" };

    const candsRaw = await this.page.evaluate<string>(`(() => {
      const S = ${S};
      const items = [...document.querySelectorAll(S.feedCard)];
      return JSON.stringify(items.map((e, i) => {
        const titleEl = S.feedCardTitle ? e.querySelector(S.feedCardTitle) : null;
        const b = e.getBoundingClientRect();
        const lines = (e.innerText || '').split('\\n').map(s => s.trim()).filter(Boolean);
        return {
          index: i,
          title: (titleEl && titleEl.textContent || '').trim() || lines[0] || '',
          firstLine: lines[0] || '',
          text: (e.innerText || '').slice(0, 80),
          x: b.x + b.width / 2,
          y: b.y + b.height / 2
        };
      }));
    })()`);
    const items = JSON.parse(candsRaw) as Array<{
      index: number;
      title: string;
      firstLine: string;
      x: number;
      y: number;
    }>;
    const cands = items.filter((x) => x.title === wantName || x.firstLine === wantName);
    if (cands.length !== 1) {
      return {
        ok: false,
        reason: cands.length === 0 ? "group-not-found" : "multiple-candidates",
        candidates: cands.map((c) => c.title || c.firstLine),
      };
    }
    const c = cands[0];
    await this.page.clickAt(c.x, c.y);
    const started = Date.now();
    while (Date.now() - started < 8000) {
      await sleep(400);
      const chk = await checkCurrent();
      if (chk.chatName === wantName || chk.placeholder === `Message ${wantName}`) {
        await sleep(1200);
        return { ok: true, alreadyOpen: false };
      }
    }
    return { ok: false, reason: "open-verify-failed" };
  }

  async scrollToBottom(): Promise<void> {
    const S = JSON.stringify(this.selectors);
    try {
      await this.page.evaluate(`(() => {
        const S = ${S};
        const scrollers = [...document.querySelectorAll('*')].filter(e =>
          e.scrollHeight > e.clientHeight + 10 && e.querySelector(S.messageWrapper));
        for (const el of scrollers) el.scrollTop = el.scrollHeight;
        return scrollers.length;
      })()`);
    } catch {
      // best effort
    }
  }

  async extractRaw(): Promise<RawFeishuMessage[]> {
    const raw = await this.page.evaluate<string>(buildExtractScript(this.selectors));
    return JSON.parse(raw) as RawFeishuMessage[];
  }

  async editorState(): Promise<{ exists: boolean; text: string; placeholder: string; sendEnabled: boolean }> {
    const S = JSON.stringify(this.selectors);
    const raw = await this.page.evaluate<string>(`(() => {
      const S = ${S};
      const ed = document.querySelector(S.editor);
      const ph = document.querySelector(S.placeholder);
      const sb = document.querySelector(S.sendButton);
      return JSON.stringify({
        exists: !!ed,
        text: ed ? (ed.innerText || '').replace(/\\u200b/g, '').trim() : '',
        placeholder: ph ? (ph.textContent || '').trim() : '',
        sendEnabled: sb ? !String(sb.className).includes('send__button--disable') : false
      });
    })()`);
    return JSON.parse(raw);
  }

  private async editorRect(): Promise<{ x: number; y: number } | null> {
    const selector = JSON.stringify(this.selectors.editor);
    const raw = await this.page.evaluate<string>(`(() => {
      const el = document.querySelector(${selector});
      if (!el) return 'null';
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: r.x + 30, y: r.y + Math.max(10, r.height / 2) });
    })()`);
    return JSON.parse(raw);
  }

  async clearEditor(): Promise<boolean> {
    const rect = await this.editorRect();
    if (!rect) return false;
    await this.page.clickAt(rect.x, rect.y);
    const mod = process.platform === "darwin" ? 4 : 2;
    await this.page.pressKey("a", { modifiers: mod });
    await sleep(100);
    await this.page.pressKey("Backspace");
    await sleep(250);
    return true;
  }

  private async clickSendButton(): Promise<void> {
    const S = JSON.stringify(this.selectors);
    const raw = await this.page.evaluate<string>(`(() => {
      const el = document.querySelector(${S}.sendButton);
      if (!el) return 'null';
      const r = el.getBoundingClientRect();
      return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2, cls: String(el.className) });
    })()`);
    const o = JSON.parse(raw);
    if (!o) throw new ChannelError("send_button_missing", "找不到发送按钮", { retryable: false });
    await this.page.clickAt(o.x, o.y);
  }

  private async waitForNewSelfMessage(
    beforeIds: Set<string>,
    text: string,
    timeoutMs: number,
  ): Promise<{ msgId: string; ts?: string; content?: string } | null> {
    const started = Date.now();
    const want = norm(text);
    const wantHead = want.slice(0, Math.min(40, want.length));
    while (Date.now() - started < timeoutMs) {
      await sleep(500);
      const raw = await this.extractRaw();
      const fresh = raw.filter((m) => !beforeIds.has(m.id));
      const hit = fresh.find((m) => {
        if (!m.self) return false;
        const got = norm(m.content);
        if (!got) return false;
        return (
          got === want || (wantHead && got.includes(wantHead)) || (got.length >= 20 && want.includes(got.slice(0, 40)))
        );
      });
      if (hit) return { msgId: hit.id, ...(hit.time ? { ts: hit.time } : {}), content: hit.content };
    }
    return null;
  }

  async sendText(text: string): Promise<{ msgId: string; ts?: string; content?: string }> {
    const ed = await this.editorState();
    if (!ed.exists) throw new ChannelError("editor_missing", "找不到消息输入框", { retryable: false });
    if (ed.sendEnabled && norm(ed.text) && norm(ed.text) !== norm(ed.placeholder)) {
      await this.clearEditor();
      await sleep(300);
      const ed2 = await this.editorState();
      if (ed2.sendEnabled && norm(ed2.text) && norm(ed2.text) !== norm(ed2.placeholder)) {
        throw new ChannelError("editor_not_clear", "输入框有残留文本且无法清空", { retryable: false });
      }
    }
    const rect = await this.editorRect();
    if (!rect) throw new ChannelError("editor_missing", "无法定位消息输入框坐标", { retryable: false });
    await this.page.clickAt(rect.x, rect.y);
    await sleep(250);
    await this.page.insertText(text);
    await sleep(600);
    const ed3 = await this.editorState();
    const head = norm(text).slice(0, Math.min(60, norm(text).length));
    if (head && !norm(ed3.text).includes(head)) {
      await this.clearEditor();
      throw new ChannelError(
        "input_verify_failed",
        `输入校验失败（输入框=${norm(ed3.text).slice(0, 200)}，期望=${norm(text).slice(0, 200)}）`,
        { retryable: false },
      );
    }
    const before = await this.extractRaw();
    const beforeIds = new Set(before.map((m) => m.id));
    await this.clickSendButton();
    let hit = await this.waitForNewSelfMessage(beforeIds, text, 3500);
    if (!hit) {
      const ed4 = await this.editorState();
      if (ed4.sendEnabled && norm(ed4.text)) {
        await this.page.pressKey("Enter");
        hit = await this.waitForNewSelfMessage(beforeIds, text, 4500);
      }
    }
    if (!hit) {
      await this.clearEditor().catch(() => {});
      const ed5 = await this.editorState().catch(() => ({}) as any);
      throw new ChannelError(
        "send_not_confirmed",
        `发送后未检测到新的自身消息（可能被拦截）；输入框=${norm(ed5.text).slice(0, 120)}`,
        { retryable: true },
      );
    }
    return hit;
  }

  private async findAttachButtonRect(): Promise<{ x: number; y: number } | null> {
    if (this.selectors.attachButton) {
      const raw = await this.page.evaluate<string>(`(() => {
        const el = document.querySelector(${JSON.stringify(this.selectors.attachButton)});
        if (!el) return 'null';
        const r = el.getBoundingClientRect();
        return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
      })()`);
      return JSON.parse(raw);
    }
    const raw = await this.page.evaluate<string>(`(() => {
      const pick = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return null;
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      };
      // Feishu web v2026: the "+" attach button is the toolbar more-button (MoreAddOutline icon)
      let el = document.querySelector('.toolbar-item-more-button') || document.querySelector('[class*="more-button"]');
      if (el) {
        const o = pick(el);
        if (o) return JSON.stringify(o);
      }
      const S = ${JSON.stringify(this.selectors)};
      const ed = document.querySelector(S.editor);
      const root = (ed && ed.closest('form')) || document.body || document;
      const cands = [...root.querySelectorAll('button, [role="button"], [class*="attach"], [class*="upload"], [class*="plus"]')]
        .filter((node) => {
          const r = node.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          const txt = (node.innerText || '').trim();
          const aria = (node.getAttribute('aria-label') || '') + ' ' + (node.getAttribute('title') || '');
          const cls = String(node.className || '');
          return txt === '+' || txt === '＋' || /attach|upload|image|file|附件|上传|图片/i.test(aria) || /attach|upload|plus/i.test(cls);
        });
      if (!cands.length) return 'null';
      const o = pick(cands[cands.length - 1]);
      return o ? JSON.stringify(o) : 'null';
    })()`);
    return JSON.parse(raw);
  }

  async sendMedia(filePath: string): Promise<{ msgId: string; ts?: string; content?: string }> {
    const abs = path.resolve(filePath);
    if (!fs.existsSync(abs)) throw new ChannelError("media_not_found", `媒体文件不存在: ${abs}`, { retryable: false });
    const before = await this.extractRaw();
    const beforeIds = new Set(before.map((m) => m.id));

    await this.page.send("Page.enable").catch(() => {});
    await this.page.send("DOM.enable").catch(() => {});
    await this.page.send("Page.setInterceptFileChooserDialog", { enabled: true }).catch(() => {});

    let chooserBackendId: number | null = null;
    let resolveChooser: (() => void) | null = null;
    const chooserPromise = new Promise<void>((resolve) => {
      resolveChooser = resolve;
      const off = this.page.on((ev) => {
        if (ev.method === "Page.fileChooserOpened" && ev.params && typeof ev.params.backendNodeId === "number") {
          chooserBackendId = ev.params.backendNodeId;
          off();
          resolve();
        }
      });
      this.pendingChooserOff = off;
    });

    const cleanup = async () => {
      if (this.pendingChooserOff) {
        this.pendingChooserOff();
        this.pendingChooserOff = null;
      }
      await this.page.send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
    };

    try {
      const attach = await this.findAttachButtonRect();
      if (!attach) throw new ChannelError("attach_button_missing", "找不到附件按钮", { retryable: false });
      await this.page.clickAt(attach.x, attach.y);
      await sleep(500);

      // Click the "Image & Video" menu item (or configured selector)
      let clickedMenu = false;
      if (this.selectors.imageMenuItem) {
        await this.page.clickSelector(this.selectors.imageMenuItem).catch(() => {});
        clickedMenu = true;
      }
      if (!clickedMenu) {
        const menuRectRaw = await this.page.evaluate<string>(`(() => {
          const re = /Image\\s*&\\s*Video|图片和视频|图片与视频/i;
          const els = [...document.querySelectorAll('*')].filter((el) => {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) return false;
            const txt = (el.innerText || '').trim();
            return txt.length > 0 && txt.length < 40 && re.test(txt);
          });
          if (!els.length) return 'null';
          const el = els[els.length - 1];
          const r = el.getBoundingClientRect();
          return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
        })()`);
        const menuRect = JSON.parse(menuRectRaw);
        if (menuRect) {
          await this.page.clickAt(menuRect.x, menuRect.y);
          clickedMenu = true;
        }
      }
      if (!clickedMenu) throw new ChannelError("media_menu_missing", "找不到图片/视频菜单项", { retryable: false });

      await Promise.race([chooserPromise, sleep(3000)]);
      if (chooserBackendId !== null) {
        await this.page.send("DOM.setFileInputFiles", { files: [abs], backendNodeId: chooserBackendId });
      } else {
        await this.page.setFileInput(this.selectors.fileInput, [abs]);
      }
      await sleep(800);

      // Confirm in upload modal ("Send") or fallback: click main send button
      const confirmRaw = await this.page.evaluate<string>(`(() => {
        const re = /^(Send|发送)$/i;
        const els = [...document.querySelectorAll('button, [role="button"]')].filter((el) => {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          const txt = (el.innerText || '').trim();
          return re.test(txt) || /send/i.test(String(el.className || ''));
        });
        if (!els.length) return 'null';
        const el = els[els.length - 1];
        const r = el.getBoundingClientRect();
        return JSON.stringify({ x: r.x + r.width / 2, y: r.y + r.height / 2, text: (el.innerText || '').trim() });
      })()`);
      const confirm = JSON.parse(confirmRaw);
      if (confirm) await this.page.clickAt(confirm.x, confirm.y);
      else await this.clickSendButton();

      // Read back a new self message (image messages may have empty text)
      const started = Date.now();
      let hit: RawFeishuMessage | undefined;
      while (Date.now() - started < 6000) {
        await sleep(500);
        const raw = await this.extractRaw();
        const fresh = raw.filter((m) => !beforeIds.has(m.id));
        hit = fresh.find(
          (m) =>
            m.self && (String(m.type || "").includes("img") || String(m.type || "").includes("image") || m.content),
        );
        if (hit) break;
      }
      if (!hit) {
        throw new ChannelError("media_send_not_confirmed", "发送图片后未检测到新的自身消息", { retryable: true });
      }
      return { msgId: hit.id, ...(hit.time ? { ts: hit.time } : {}), ...(hit.content ? { content: hit.content } : {}) };
    } finally {
      await cleanup();
    }
  }
}
