import type { Notifier } from "./endpoints.js";
import { nextBackoff, sleep } from "./errors.js";
import type { HealthRegistry } from "./health.js";
import { acceptEnvelope } from "./ingress.js";
import { emptyCursor } from "./state-store.js";
import type { StateStore } from "./state-store.js";
import type {
  AdapterContext,
  AdapterState,
  AgentEndpoint,
  AppConfig,
  ChannelAdapter,
  ChannelConfig,
  HealthReport,
  Logger,
  RouteRule,
} from "./types.js";

export interface LoopRunnerDeps {
  adapter: ChannelAdapter;
  channel: ChannelConfig;
  config: AppConfig;
  state: AdapterState;
  stateStore: StateStore;
  routes: RouteRule[];
  endpoints: Map<string, AgentEndpoint>;
  notifier: Notifier;
  logger: Logger;
  health: HealthRegistry;
  adapterContext: AdapterContext;
  sleepFn?: (ms: number) => Promise<void>;
  heartbeatEveryMs?: number;
  maxHeartbeatLogs?: boolean;
}

function alertText(channelId: string, key: string, detail: string | undefined, screenshot?: string): string {
  const tail = screenshot ? ` | 截图：${screenshot}` : "";
  return `【channel-loop 告警】channel=${channelId} | 事件=${key} | 详情=${detail ?? ""}${tail}`;
}

export class LoopRunner {
  private readonly deps: LoopRunnerDeps;
  private lastHeartbeatLogAt = 0;
  private backoffMs = 0;
  private initialized = false;

  constructor(deps: LoopRunnerDeps) {
    this.deps = deps;
  }

  private get log(): Logger {
    return this.deps.logger;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.deps.adapter.init(this.deps.adapterContext);
    this.initialized = true;
  }

  private async alertOnce(key: string, detail?: string, screenshot?: string): Promise<void> {
    const { state, stateStore, channel, notifier, logger } = this.deps;
    const prev = state.alerts[key];
    if (prev?.active) return;
    state.alerts[key] = { active: true, since: new Date().toISOString(), detail };
    stateStore.save(state);
    logger.warn("alert", { channel: channel.id, key, detail: detail ?? "" });
    await notifier.notify(key, alertText(channel.id, key, detail, screenshot));
  }

  private async clearRecoveredAlerts(): Promise<void> {
    const { state, stateStore, channel, notifier, logger } = this.deps;
    const active = Object.entries(state.alerts).filter(([, a]) => a.active);
    if (active.length === 0) return;
    for (const [key] of active) {
      state.alerts[key] = { active: false };
    }
    stateStore.save(state);
    logger.info("recovered", { channel: channel.id, keys: active.map(([k]) => k) });
    await notifier.notify(
      "recovered",
      `【channel-loop 恢复】channel=${channel.id} | 已恢复：${active.map(([k]) => k).join(", ")}`,
    );
  }

  private async handleHealth(health: HealthReport): Promise<boolean> {
    const { channel, health: registry } = this.deps;
    registry.update(channel.id, {
      platform: channel.platform,
      status: health.status,
      detail: health.detail,
    });
    if (health.status !== "ok") {
      await this.alertOnce(health.status, health.detail, health.screenshot);
      return false;
    }
    return true;
  }

  async tickOnce(): Promise<void> {
    const { adapter, channel, state, stateStore, config, routes, endpoints, logger, health, notifier } = this.deps;
    state.stats.lastTickAt = new Date().toISOString();
    try {
      const healthReport = await adapter.inspect();
      const ok = await this.handleHealth(healthReport);
      if (!ok) {
        state.stats.cycles += 1;
        stateStore.save(state);
        health.heartbeat(channel.id, {
          status: healthReport.status,
          lastTickAt: state.stats.lastTickAt,
          stats: state.stats,
        });
        return;
      }

      let allOk = true;
      let lastSeen = "";
      for (const conv of channel.conversations) {
        const cursor = state.cursors[conv.id] ?? emptyCursor();
        state.cursors[conv.id] = cursor;
        const res = await adapter.poll(conv, cursor);
        if (res.health.status !== "ok") {
          allOk = false;
          const healthy = await this.handleHealth(res.health);
          if (!healthy) continue;
        }
        if (!cursor.baselineDone) {
          const messages = res.messages;
          const lastMsg = messages[messages.length - 1];
          cursor.baselineDone = true;
          cursor.baselineAt = new Date().toISOString();
          cursor.seenIds = messages.map((m) => m.msgId).slice(-config.seenMax);
          cursor.lastSeenId = lastMsg?.msgId;
          if (lastMsg?.ts) cursor.lastSeenTs = lastMsg.ts;
          stateStore.save(state);
          logger.info("baseline", {
            channel: channel.id,
            conversation: conv.id,
            count: messages.length,
            lastSeenId: cursor.lastSeenId ?? null,
          });
          lastSeen = cursor.lastSeenId ?? lastSeen;
          continue;
        }

        const unseen = res.messages.filter((m) => !cursor.seenIds.includes(m.msgId));
        for (const env of unseen) {
          env.conversation.id = conv.id;
          if (!env.conversation.name) env.conversation.name = conv.match.name ?? conv.id;
          const r = await acceptEnvelope(env, {
            state,
            stateStore,
            routes,
            endpoints,
            logger,
            seenMax: config.seenMax,
            config,
          });
          if (r.reason === "self") {
            logger.debug("ingress.self", { channel: channel.id, msgId: env.msgId });
          } else if (r.dispatched) {
            logger.info("new_message", {
              channel: channel.id,
              conversation: conv.id,
              msgId: env.msgId,
              sender: env.sender.name,
              type: env.type,
              text: env.text.slice(0, 200),
              delivered: r.delivered,
            });
          }
        }
        if (unseen.length > 0) {
          stateStore.save(state);
        }
        lastSeen = cursor.lastSeenId ?? lastSeen;

        if (unseen.length === 0) {
          const now = Date.now();
          if (!this.lastHeartbeatLogAt || now - this.lastHeartbeatLogAt > 120_000) {
            this.lastHeartbeatLogAt = now;
            logger.info("heartbeat", {
              channel: channel.id,
              conversation: conv.id,
              msgs: res.messages.length,
              lastSeen: cursor.lastSeenId ?? null,
            });
          }
        }
      }

      if (allOk) await this.clearRecoveredAlerts();
      state.stats.cycles += 1;
      state.stats.lastError = undefined;
      stateStore.save(state);
      health.heartbeat(channel.id, {
        platform: channel.platform,
        status: "ok",
        lastTickAt: state.stats.lastTickAt,
        lastSeen,
        stats: state.stats,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      state.stats.lastError = msg.slice(0, 300);
      state.stats.cycles += 1;
      stateStore.save(state);
      logger.error("cycle.failed", e, { channel: channel.id });
      await notifier.notify("disconnected", alertText(channel.id, "disconnected", msg));
      health.update(channel.id, { platform: channel.platform, status: "disconnected", detail: msg });
      throw e;
    }
  }

  async run(signal: AbortSignal): Promise<void> {
    const sleepFn = this.deps.sleepFn ?? sleep;
    await this.init();
    this.log.info("loop.start", {
      channel: this.deps.channel.id,
      pollMs: this.deps.channel.pollMs,
      conversations: this.deps.channel.conversations.map((c) => c.id),
    });
    while (!signal.aborted) {
      try {
        await this.tickOnce();
        this.backoffMs = 0;
      } catch (e) {
        this.backoffMs = nextBackoff(this.backoffMs);
        this.log.warn("loop.backoff", { channel: this.deps.channel.id, backoffMs: this.backoffMs });
      }
      if (signal.aborted) break;
      const waitMs = this.deps.channel.pollMs + this.backoffMs;
      await abortableSleep(sleepFn, waitMs, signal);
    }
    this.log.info("loop.stop", { channel: this.deps.channel.id });
  }
}

async function abortableSleep(sleepFn: (ms: number) => Promise<void>, ms: number, signal: AbortSignal) {
  if (signal.aborted) return;
  const onAbort = () => {};
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([
      sleepFn(ms),
      new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
