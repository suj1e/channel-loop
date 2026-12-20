import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { DaemonLock } from "../../src/core/lock.js";
import { tempDir } from "../helpers.js";

describe("DaemonLock", () => {
  it("acquires, rejects a second live holder, releases, then re-acquires", () => {
    const dir = tempDir();
    const lock = new DaemonLock(dir);
    expect(lock.acquire()).toEqual({ ok: true });
    expect(fs.existsSync(lock.filePath)).toBe(true);
    const second = new DaemonLock(dir).acquire();
    expect(second.ok).toBe(false);
    lock.release();
    expect(new DaemonLock(dir).acquire()).toEqual({ ok: true });
  });

  it("replaces a stale lock whose pid is not alive", () => {
    const dir = tempDir();
    const lock = new DaemonLock(dir);
    fs.mkdirSync(lock.filePath.replace(/\/daemon\.lock$/, ""), { recursive: true });
    fs.writeFileSync(lock.filePath, JSON.stringify({ pid: 999999, startedAt: "old" }));
    expect(lock.acquire()).toEqual({ ok: true });
  });
});
