import { ChannelError } from "../../core/errors.js";
import type { BrowserCdpConfig, BrowserCdpDriver, CdpPage, DriverContext, HealthReport } from "../../core/types.js";
import { ensureChromeRunning } from "./chrome.js";
import { connectCdp, createTarget, listTargets, probeCdp } from "./client.js";

export class CdpDriver implements BrowserCdpDriver {
  readonly kind = "browser-cdp" as const;
  private cfg!: BrowserCdpConfig;
  private ctx!: DriverContext;
  private page: CdpPage | null = null;

  async init(cfg: BrowserCdpConfig, ctx: DriverContext): Promise<void> {
    this.cfg = cfg;
    this.ctx = ctx;
  }

  get config(): BrowserCdpConfig {
    return this.cfg;
  }

  async ensureRunning(): Promise<boolean> {
    if (!this.cfg) throw new Error("CdpDriver not initialized");
    return ensureChromeRunning(this.cfg, this.ctx.logger, this.ctx.logsDir);
  }

  private hostOf(url: string): string {
    try {
      return new URL(url).host;
    } catch {
      return "";
    }
  }

  async connect(targetUrlPattern?: RegExp): Promise<CdpPage> {
    if (!this.cfg) throw new Error("CdpDriver not initialized");
    if (!(await probeCdp(this.cfg.cdpPort))) {
      throw new ChannelError("cdp_unreachable", `Chrome CDP not reachable on port ${this.cfg.cdpPort}`, {
        retryable: true,
      });
    }
    const host = this.hostOf(this.cfg.url);
    const targets = await listTargets(this.cfg.cdpPort);
    const pages = targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
    const pick =
      (targetUrlPattern ? pages.find((t) => targetUrlPattern.test(t.url || "")) : undefined) ??
      pages.find((t) => (t.url || "").includes(host)) ??
      pages[0];
    let target = pick;
    if (!target) {
      target = await createTarget(this.cfg.cdpPort, this.cfg.url);
    }
    if (!target?.webSocketDebuggerUrl) {
      throw new ChannelError("no_page_target", `No CDP page target on port ${this.cfg.cdpPort}`, {
        retryable: true,
      });
    }
    const page = await connectCdp(target.webSocketDebuggerUrl);
    this.ctx.logger.debug("cdp.connected", {
      channel: this.ctx.channelId,
      targetId: target.id,
      url: target.url,
      title: target.title,
    });
    return page;
  }

  async ensurePage(targetUrlPattern?: RegExp): Promise<CdpPage> {
    if (this.page) {
      // verify connection is still alive with a cheap call
      try {
        await this.page.evaluate("1 + 1");
        return this.page;
      } catch {
        this.closePage();
      }
    }
    const running = await this.ensureRunning();
    if (!running) {
      throw new ChannelError("cdp_unreachable", `Chrome not running on port ${this.cfg.cdpPort} (autoLaunch=false)`, {
        retryable: true,
      });
    }
    this.page = await this.connect(targetUrlPattern);
    return this.page;
  }

  closePage(): void {
    if (this.page) {
      try {
        this.page.close();
      } catch {}
      this.page = null;
    }
  }

  async health(): Promise<HealthReport> {
    const reachable = await probeCdp(this.cfg.cdpPort);
    return {
      status: reachable ? "ok" : "disconnected",
      detail: reachable ? undefined : `CDP port ${this.cfg.cdpPort} unreachable`,
      at: new Date().toISOString(),
    };
  }

  async close(): Promise<void> {
    this.closePage();
  }
}
