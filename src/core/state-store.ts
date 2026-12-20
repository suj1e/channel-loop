import fs from "node:fs";
import path from "node:path";
import type { AdapterState } from "./types.js";

export const STATE_SCHEMA_VERSION = 1;

export function freshState(channel: string, platform: string): AdapterState {
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    channel,
    platform,
    driver: "browser-cdp",
    cursors: {},
    outbox: [],
    alerts: {},
    stats: { messagesIn: 0, sendsOk: 0, sendsFailed: 0, cycles: 0 },
    updatedAt: new Date().toISOString(),
  };
}

export function emptyCursor() {
  return { baselineDone: false, seenIds: [] as string[] };
}

export class StateStore {
  readonly stateDir: string;
  readonly channel: string;
  readonly platform: string;
  readonly filePath: string;

  constructor(stateDir: string, channel: string, platform: string) {
    this.stateDir = stateDir;
    this.channel = channel;
    this.platform = platform;
    this.filePath = path.join(stateDir, "state", `${channel}.json`);
  }

  load(): AdapterState {
    if (!fs.existsSync(this.filePath)) return freshState(this.channel, this.platform);
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (!raw || typeof raw !== "object") throw new Error("state is not an object");
      if (raw.schemaVersion !== STATE_SCHEMA_VERSION) {
        throw new Error(`unsupported state schemaVersion ${raw.schemaVersion}`);
      }
      const base = freshState(this.channel, this.platform);
      return {
        ...base,
        ...raw,
        cursors: raw.cursors && typeof raw.cursors === "object" ? raw.cursors : {},
        outbox: Array.isArray(raw.outbox) ? raw.outbox : [],
        alerts: raw.alerts && typeof raw.alerts === "object" ? raw.alerts : {},
        stats: { ...base.stats, ...(raw.stats ?? {}) },
      };
    } catch (err) {
      // Back up corrupt state and start fresh (alert via caller log if needed)
      try {
        const backup = `${this.filePath}.corrupt-${Date.now()}`;
        fs.renameSync(this.filePath, backup);
      } catch {
        // ignore
      }
      return freshState(this.channel, this.platform);
    }
  }

  save(state: AdapterState): void {
    state.updatedAt = new Date().toISOString();
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
    const json = JSON.stringify(state, null, 2);
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      fs.writeFileSync(fd, json);
      try {
        fs.fsyncSync(fd);
      } catch {
        // fsync may not be supported on some pseudo filesystems
      }
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.filePath);
  }
}
