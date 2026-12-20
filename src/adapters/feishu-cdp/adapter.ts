import fs from "node:fs";
import path from "node:path";
import { AsyncMutex, ChannelError, errorMessage } from "../../core/errors.js";
import type {
  AdapterContext,
  BrowserCdpDriver,
  Capabilities,
  ChannelAdapter,
  ChannelConfig,
  Cursor,
  Envelope,
  HealthReport,
  OutboundMessage,
  PollConversationConfig,
  PollResult,
  SendResult,
} from "../../core/types.js";
import { screenshotName } from "../../drivers/cdp/client.js";
import { CdpDriver } from "../../drivers/cdp/driver.js";
import { FeishuPage, norm } from "./page.js";
import { normalizeRawMessages } from "./parse.js";
import { FEISHU_LOGIN_URL_PATTERNS } from "./selectors.js";

export class FeishuCdpAdapter implements ChannelAdapter {
  readonly id: string;
  readonly platform = "feishu";
  readonly driver = "browser-cdp" as const;
  readonly capabilities: Capabilities = {
    textIn: true,
    textOut: true,
    mediaIn: false,
    mediaOut: true,
    edit: false,
    delete: false,
    threads: false,
    reactions: false,
    readReceipt: true,
    multiConversation: true,
  };

  private readonly channel: ChannelConfig;
  private readonly mutex = new AsyncMutex();
  private ctx!: AdapterContext;
  private cdp!: BrowserCdpDriver;
  private fpage: FeishuPage | null = null;

  constructor(channel: ChannelConfig) {
    this.channel = channel;
    this.id = channel.id;
  }

  async init(ctx: AdapterContext): Promise<void> {
    this.ctx = ctx;
    const driver = new CdpDriver();
    await driver.init(this.channel.driverConfig, {
      channelId: this.channel.id,
      stateDir: ctx.stateDir,
      logsDir: ctx.logsDir,
      logger: ctx.logger,
    });
    this.cdp = driver;
  }

  private async ensurePage(): Promise<FeishuPage> {
    const page = await this.cdp.ensurePage(/feishu\.cn/);
    this.fpage = new FeishuPage(page, this.channel, this.ctx);
    return this.fpage;
  }

  private async snapshot(prefix: string): Promise<string | undefined> {
    if (!this.channel.screenshot.enabled || !this.fpage) return undefined;
    try {
      fs.mkdirSync(this.ctx.mediaDir, { recursive: true });
      const file = path.join(this.ctx.mediaDir, screenshotName(prefix));
      await this.fpage.rawPage.screenshot(file);
      return file;
    } catch {
      return undefined;
    }
  }

  private isLoginUrl(url: string): boolean {
    const patterns = this.channel.driverConfig.loginUrlPatterns.length
      ? this.channel.driverConfig.loginUrlPatterns
      : FEISHU_LOGIN_URL_PATTERNS;
    return patterns.some((p) => url.includes(p));
  }

  private async checkReady(fpage: FeishuPage): Promise<HealthReport> {
    let info = await fpage.pageInfo();
    const at = () => new Date().toISOString();
    if (this.isLoginUrl(info.url) || info.loginForm) {
      const shot = await this.snapshot("alert-login-lost");
      return {
        status: "login_lost",
        detail: `登录态失效：URL=${info.url} title=${info.title}`,
        ...(shot ? { screenshot: shot } : {}),
        at: at(),
      };
    }
    if (info.hasFeed === 0 && !info.hasEditor) {
      this.ctx.logger.warn("feishu.page_recover", { channel: this.id, url: info.url });
      await fpage.rawPage.send("Page.navigate", { url: this.channel.driverConfig.url }).catch(() => {});
      await fpage.rawPage.wait(5000);
      info = await fpage.pageInfo();
      if (this.isLoginUrl(info.url) || info.loginForm) {
        const shot = await this.snapshot("alert-login-lost");
        return {
          status: "login_lost",
          detail: `登录态失效（导航后）：URL=${info.url} title=${info.title}`,
          ...(shot ? { screenshot: shot } : {}),
          at: at(),
        };
      }
      if (info.hasFeed === 0 && !info.hasEditor) {
        const shot = await this.snapshot("alert-page-changed");
        return {
          status: "page_changed",
          detail: `飞书页面异常/未加载出会话列表：URL=${info.url} title=${info.title}`,
          ...(shot ? { screenshot: shot } : {}),
          at: at(),
        };
      }
    }
    return { status: "ok", checks: { hasFeed: info.hasFeed > 0, hasEditor: info.hasEditor }, at: at() };
  }

  async inspect(): Promise<HealthReport> {
    return this.mutex.run(async () => {
      try {
        const fpage = await this.ensurePage();
        return await this.checkReady(fpage);
      } catch (e) {
        this.cdp?.close?.().catch(() => {});
        return {
          status: "disconnected",
          detail: errorMessage(e),
          at: new Date().toISOString(),
        };
      }
    });
  }

  async checkConversation(conv: PollConversationConfig): Promise<HealthReport> {
    return this.mutex.run(async () => {
      try {
        const fpage = await this.ensurePage();
        const ready = await this.checkReady(fpage);
        if (ready.status !== "ok") return ready;
        const res = await fpage.ensureConversation(conv);
        return {
          status: res.ok ? "ok" : "page_changed",
          detail: res.ok
            ? undefined
            : `conversation=${conv.id} reason=${res.reason} candidates=${(res.candidates ?? []).join("/")}`,
          checks: { conversation: res.ok },
          at: new Date().toISOString(),
        };
      } catch (e) {
        return { status: "disconnected", detail: errorMessage(e), at: new Date().toISOString() };
      }
    });
  }

  async poll(conv: PollConversationConfig, _cursor: Cursor): Promise<PollResult> {
    return this.mutex.run(async () => {
      try {
        const fpage = await this.ensurePage();
        const ready = await this.checkReady(fpage);
        if (ready.status !== "ok") return { messages: [], health: ready };
        const ensured = await fpage.ensureConversation(conv);
        if (!ensured.ok) {
          const shot = await this.snapshot("alert-group-candidates");
          return {
            messages: [],
            health: {
              status: "page_changed",
              detail: `无法进入会话 ${conv.id}：${ensured.reason}${
                ensured.candidates?.length ? ` 候选=${ensured.candidates.join(" / ")}` : ""
              }`,
              ...(shot ? { screenshot: shot } : {}),
              at: new Date().toISOString(),
            },
          };
        }
        await fpage.scrollToBottom();
        await fpage.rawPage.wait(350);
        let raw = await fpage.extractRaw();
        if (raw.length === 0) {
          await fpage.rawPage.wait(1000);
          await fpage.scrollToBottom();
          await fpage.rawPage.wait(300);
          raw = await fpage.extractRaw();
        }
        const messages: Envelope[] = normalizeRawMessages(raw, conv, {
          channel: this.id,
          now: new Date().toISOString(),
          senderNameFallback: this.channel.senderNameFallback,
        });
        return { messages, health: { status: "ok", at: new Date().toISOString() } };
      } catch (e) {
        this.cdp?.close?.().catch(() => {});
        return {
          messages: [],
          health: { status: "disconnected", detail: errorMessage(e), at: new Date().toISOString() },
        };
      }
    });
  }

  private resolveConversation(idOrName: string): PollConversationConfig | undefined {
    return this.channel.conversations.find(
      (c) => c.id === idOrName || c.match.name === idOrName || c.match.nativeId === idOrName,
    );
  }

  async send(msg: OutboundMessage): Promise<SendResult> {
    const conversationId = msg.conversation;
    return this.mutex.run(async () => {
      let shot: string | undefined;
      try {
        const fpage = await this.ensurePage();
        const info = await fpage.pageInfo();
        if (this.isLoginUrl(info.url) || info.loginForm) {
          shot = await this.snapshot("send-fail-login");
          throw new ChannelError("login_lost", `掉登录：URL=${info.url} title=${info.title}`, { retryable: false });
        }
        const conv = this.resolveConversation(msg.conversation);
        if (!conv) {
          throw new ChannelError("conversation_not_found", `配置里找不到会话: ${msg.conversation}`, {
            retryable: false,
          });
        }
        const ensured = await fpage.ensureConversation(conv);
        if (!ensured.ok) {
          throw new ChannelError(
            "conversation_not_found",
            `无法进入会话 ${conv.id}: ${ensured.reason}${ensured.candidates ? ` (${ensured.candidates.join("/")})` : ""}`,
            { retryable: false },
          );
        }
        await fpage.rawPage.wait(500);
        let last: { msgId: string; ts?: string; content?: string } | undefined;
        const text = (msg.text ?? "").trim();
        if (text) {
          last = await fpage.sendText(text);
        }
        for (const m of msg.media ?? []) {
          if (text && last) await fpage.rawPage.wait(600);
          const abs = path.resolve(m.path);
          if (!fs.existsSync(abs)) {
            throw new ChannelError("media_not_found", `媒体文件不存在: ${abs}`, { retryable: false });
          }
          last = await fpage.sendMedia(abs);
        }
        if (!last) {
          throw new ChannelError("empty_message", "消息文本为空且无媒体", { retryable: false });
        }
        if (this.channel.screenshot.enabled && this.channel.screenshot.onSend) {
          shot = await this.snapshot("send-success");
        }
        return {
          ok: true,
          channel: this.id,
          conversation: conv.id,
          msgId: last.msgId,
          ...(last.ts ? { ts: last.ts } : {}),
          ...(last.content ? { content: last.content } : {}),
          ...(shot ? { screenshot: shot } : {}),
          attempts: 1,
        };
      } catch (e) {
        shot = await this.snapshot("send-fail");
        if (e instanceof ChannelError) throw e;
        throw new ChannelError("send_error", errorMessage(e), { retryable: true });
      }
    });
  }

  async findSelfMessage(conversation: string, text: string): Promise<{ msgId: string; ts?: string } | null> {
    return this.mutex.run(async () => {
      try {
        const fpage = await this.ensurePage();
        const conv = this.resolveConversation(conversation);
        if (!conv) return null;
        const ensured = await fpage.ensureConversation(conv);
        if (!ensured.ok) return null;
        await fpage.scrollToBottom();
        await fpage.rawPage.wait(300);
        const raw = await fpage.extractRaw();
        const want = norm(text);
        const head = want.slice(0, Math.min(40, want.length));
        for (let i = raw.length - 1; i >= 0; i--) {
          const m = raw[i];
          if (!m.self) continue;
          const got = norm(m.content);
          if (got && (got === want || (head && got.includes(head)))) {
            return { msgId: m.id, ...(m.time ? { ts: m.time } : {}) };
          }
        }
        return null;
      } catch {
        return null;
      }
    });
  }

  async close(): Promise<void> {
    try {
      await this.cdp?.close();
    } catch {
      // ignore
    }
  }
}

export function createFeishuAdapter(channel: ChannelConfig): ChannelAdapter {
  return new FeishuCdpAdapter(channel);
}
