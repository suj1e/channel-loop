import fs from "node:fs";
import path from "node:path";
import type { AdapterState, Logger } from "./types.js";

export interface StatusChannel {
  channel: string;
  platform: string;
  status: string;
  detail?: string;
  lastTickAt?: string;
  lastSeen?: string;
  stats?: AdapterState["stats"];
  updatedAt: string;
}

export interface RuntimeStatus {
  updatedAt: string;
  channels: Record<string, StatusChannel>;
}

export class HealthRegistry {
  private readonly runtimeDir: string;
  private readonly channels: Record<string, StatusChannel> = {};
  private readonly logger: Logger;

  constructor(runtimeDir: string, logger: Logger) {
    this.runtimeDir = runtimeDir;
    this.logger = logger;
  }

  update(channel: string, patch: Partial<StatusChannel>): void {
    const prev = this.channels[channel];
    this.channels[channel] = {
      ...(prev ?? { channel, platform: "unknown", status: "unknown", updatedAt: new Date().toISOString() }),
      channel,
      platform: patch.platform ?? prev?.platform ?? "unknown",
      status: patch.status ?? prev?.status ?? "unknown",
      ...patch,
      updatedAt: new Date().toISOString(),
    } as StatusChannel;
    this.write();
  }

  heartbeat(channel: string, patch: Partial<StatusChannel>): void {
    const prev = this.channels[channel];
    if (!prev) {
      this.update(channel, patch);
      return;
    }
    this.channels[channel] = { ...prev, ...patch, updatedAt: new Date().toISOString() } as StatusChannel;
    this.write();
  }

  snapshot(): RuntimeStatus {
    return { updatedAt: new Date().toISOString(), channels: { ...this.channels } };
  }

  write(): void {
    try {
      fs.mkdirSync(this.runtimeDir, { recursive: true });
      const file = path.join(this.runtimeDir, "status.json");
      const tmp = `${file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(this.snapshot(), null, 2));
      fs.renameSync(tmp, file);
    } catch (e) {
      this.logger.warn("health.write_failed", { detail: e instanceof Error ? e.message : String(e) });
    }
  }
}
