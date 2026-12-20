import path from "node:path";
import { createFeishuAdapter } from "../adapters/feishu-cdp/adapter.js";
import { ensureStateDirs } from "./config.js";
import { Notifier, buildEndpoints } from "./endpoints.js";
import { HealthRegistry } from "./health.js";
import { IpcServer, isPidAlive, readDaemonInfo, removeDaemonInfo, writeDaemonInfo } from "./ipc.js";
import { DaemonLock } from "./lock.js";
import { FileLogger } from "./logger.js";
import { LoopRunner } from "./loop-runner.js";
import { recoverStuckOutbox, sendWithOutbox } from "./send.js";
import { StateStore } from "./state-store.js";
import type { AppConfig, ChannelAdapter, ChannelConfig, OutboundMessage } from "./types.js";

export interface RunOptions {
  config: AppConfig;
  onlyChannel?: string;
  once?: boolean;
  echoLogs?: boolean;
}

interface ChannelRuntime {
  channel: ChannelConfig;
  adapter: ChannelAdapter;
  store: StateStore;
  state: ReturnType<StateStore["load"]>;
  runner: LoopRunner;
}

export function createAdapter(channel: ChannelConfig): ChannelAdapter {
  if (channel.platform === "feishu") return createFeishuAdapter(channel);
  throw new Error(
    `Unsupported platform "${channel.platform}" in v0.1 (feishu implemented; discord-cdp planned for v0.2; browser-cdp only, no bot drivers)`,
  );
}

export async function runDaemon(opts: RunOptions): Promise<number> {
  const { config } = opts;
  ensureStateDirs(config.stateDir);
  const logsDir = path.join(config.stateDir, "logs");
  const logger = new FileLogger({
    level: config.logLevel,
    logsDir,
    echo: opts.echoLogs ?? true,
    logMessageText: config.security.logMessageText,
    redactSecrets: config.security.redactSecrets,
  });

  const channels = opts.onlyChannel ? config.channels.filter((c) => c.id === opts.onlyChannel) : config.channels;
  if (channels.length === 0) {
    logger.error("channel.not_found", `${opts.onlyChannel ?? ""}`);
    return 1;
  }
  const endpoints = buildEndpoints(config.endpoints);
  const notifier = new Notifier(config.notifiers, logger);
  const health = new HealthRegistry(path.join(config.stateDir, "runtime"), logger);
  const ac = new AbortController();

  const runtimes: ChannelRuntime[] = [];
  for (const channel of channels) {
    const adapter = createAdapter(channel);
    const store = new StateStore(config.stateDir, channel.id, channel.platform);
    const state = store.load();
    const mediaDir = path.join(config.stateDir, "media", channel.id);
    const runner = new LoopRunner({
      adapter,
      channel,
      config,
      state,
      stateStore: store,
      routes: config.routes,
      endpoints,
      notifier,
      logger,
      health,
      adapterContext: { stateDir: config.stateDir, mediaDir, logsDir, logger, signal: ac.signal },
    });
    runtimes.push({ channel, adapter, store, state, runner });
  }

  if (opts.once) {
    let code = 0;
    for (const rt of runtimes) {
      try {
        await rt.runner.init();
        await rt.runner.tickOnce();
      } catch (e) {
        logger.error("once.failed", e, { channel: rt.channel.id });
        code = 1;
      } finally {
        await rt.adapter.close().catch(() => {});
      }
    }
    return code;
  }

  const lock = new DaemonLock(config.stateDir);
  const acquired = lock.acquire();
  if (!acquired.ok) {
    process.stderr.write(
      `channel-loop daemon already running (pid=${acquired.pid ?? "unknown"}); lock=${lock.filePath}\n`,
    );
    return 1;
  }

  let ipc: IpcServer | null = null;
  try {
    const findRuntime = (channelId?: string): ChannelRuntime => {
      if (channelId) {
        const hit = runtimes.find((r) => r.channel.id === channelId);
        if (!hit) throw new Error(`unknown channel: ${channelId}`);
        return hit;
      }
      if (runtimes.length === 1) return runtimes[0];
      throw new Error("channel is required when multiple channels are configured");
    };

    ipc = new IpcServer({
      send: async (body: any) => {
        const rt = findRuntime(body?.channel);
        const media = Array.isArray(body?.media)
          ? body.media.map((m: any) => ({
              path: String(m?.path ?? ""),
              kind: (m?.kind === "file" ? "file" : "image") as "file" | "image",
              ...(m?.name ? { name: String(m.name) } : {}),
            }))
          : undefined;
        const msg: OutboundMessage = {
          channel: rt.channel.id,
          conversation: String(body?.conversation ?? ""),
          ...(typeof body?.text === "string" ? { text: body.text } : {}),
          ...(media?.length ? { media } : {}),
          ...(body?.idempotencyKey ? { idempotencyKey: String(body.idempotencyKey) } : {}),
          ...(body?.dryRun ? { dryRun: true } : {}),
        };
        const result = await sendWithOutbox(
          {
            adapter: rt.adapter,
            stateStore: rt.store,
            state: rt.state,
            channelConfig: rt.channel,
            config,
            logger,
          },
          msg,
        );
        if (!result.ok && result.error?.code === "login_lost") {
          await notifier.notify(
            "send_failed",
            `【channel-loop 告警】channel=${rt.channel.id} | 事件=send_failed | 详情=${result.error.message}`,
          );
        } else if (!result.ok) {
          await notifier.notify(
            "send_failed",
            `【channel-loop 告警】channel=${rt.channel.id} | 事件=send_failed | 详情=${result.error?.code}: ${result.error?.message}`,
          );
        }
        health.heartbeat(rt.channel.id, { stats: rt.state.stats });
        return result;
      },
      status: async () => ({
        ...health.snapshot(),
        daemon: { pid: process.pid, port: ipc?.port, channels: channels.map((c) => c.id) },
      }),
      channels: async () =>
        config.channels.map((c) => ({
          id: c.id,
          platform: c.platform,
          driver: c.driver,
          pollMs: c.pollMs,
          conversations: c.conversations.map((conv) => ({ id: conv.id, match: conv.match })),
        })),
    });
    const port = await ipc.listen();
    writeDaemonInfo(config.stateDir, {
      pid: process.pid,
      port,
      token: ipc.authToken,
      startedAt: new Date().toISOString(),
      channels: channels.map((c) => c.id),
    });
    logger.info("daemon.start", {
      pid: process.pid,
      port,
      channels: channels.map((c) => c.id),
      config: config.configPath,
    });

    const shutdown = () => {
      if (!ac.signal.aborted) {
        logger.info("daemon.signal", { pid: process.pid });
        ac.abort();
      }
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);

    // Recover interrupted sends before loops start
    for (const rt of runtimes) {
      try {
        await rt.runner.init();
        await recoverStuckOutbox({
          adapter: rt.adapter,
          stateStore: rt.store,
          state: rt.state,
          channelConfig: rt.channel,
          config,
          logger,
        });
      } catch (e) {
        logger.warn("daemon.recovery_failed", {
          channel: rt.channel.id,
          detail: e instanceof Error ? e.message : String(e),
        });
      }
    }

    const loopPromises = runtimes.map((rt) => rt.runner.run(ac.signal));
    await Promise.allSettled(loopPromises);

    for (const rt of runtimes) {
      await rt.adapter.close().catch(() => {});
    }
    await ipc.close();
    removeDaemonInfo(config.stateDir, process.pid);
    lock.release();
    logger.info("daemon.stop", { pid: process.pid });
    return 0;
  } catch (e) {
    logger.error("daemon.fatal", e);
    for (const rt of runtimes) await rt.adapter.close().catch(() => {});
    if (ipc) await ipc.close().catch(() => {});
    removeDaemonInfo(config.stateDir, process.pid);
    lock.release();
    return 1;
  }
}

export function daemonStatusRunning(config: AppConfig): boolean {
  const info = readDaemonInfo(config.stateDir);
  return !!info && isPidAlive(info.pid);
}
