import fs from "node:fs";
import path from "node:path";

function isAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

export class DaemonLock {
  readonly filePath: string;

  constructor(stateDir: string) {
    this.filePath = path.join(stateDir, "locks", "daemon.lock");
  }

  acquire(): { ok: true } | { ok: false; pid: number | null } {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(this.filePath, "wx", 0o600);
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
        fs.closeSync(fd);
        return { ok: true };
      } catch (e: any) {
        if (e?.code !== "EEXIST") throw e;
        let pid: number | null = null;
        try {
          const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
          pid = typeof raw.pid === "number" ? raw.pid : null;
        } catch {
          pid = null;
        }
        if (pid && isAlive(pid)) return { ok: false, pid };
        try {
          fs.unlinkSync(this.filePath);
        } catch {
          // ignore
        }
      }
    }
    return { ok: false, pid: null };
  }

  release(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (raw.pid === process.pid) fs.unlinkSync(this.filePath);
    } catch {
      // ignore
    }
  }
}

export { isAlive };
