import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

export interface DaemonInfo {
  pid: number;
  port: number;
  token: string;
  startedAt: string;
  channels: string[];
}

export function daemonInfoPath(stateDir: string): string {
  return path.join(stateDir, "runtime", "daemon.json");
}

export function readDaemonInfo(stateDir: string): DaemonInfo | null {
  try {
    const raw = JSON.parse(fs.readFileSync(daemonInfoPath(stateDir), "utf8"));
    if (!raw || typeof raw.port !== "number" || typeof raw.token !== "string") return null;
    return raw as DaemonInfo;
  } catch {
    return null;
  }
}

export function writeDaemonInfo(stateDir: string, info: DaemonInfo): void {
  const file = daemonInfoPath(stateDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {}
}

export function removeDaemonInfo(stateDir: string, pid: number): void {
  try {
    const info = readDaemonInfo(stateDir);
    if (!info || info.pid === pid) fs.unlinkSync(daemonInfoPath(stateDir));
  } catch {}
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

export interface IpcHandlers {
  send(body: any): Promise<any>;
  status(): any;
  channels(): any;
}

export class IpcServer {
  private readonly handlers: IpcHandlers;
  private readonly token: string;
  private server: http.Server | null = null;
  port = 0;

  constructor(handlers: IpcHandlers, token = crypto.randomBytes(24).toString("hex")) {
    this.handlers = handlers;
    this.token = token;
  }

  get authToken(): string {
    return this.token;
  }

  async listen(): Promise<number> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = this.server.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
    return this.port;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      const auth = req.headers.authorization ?? "";
      if (auth !== `Bearer ${this.token}`) {
        json(401, { ok: false, error: { code: "unauthorized", message: "invalid token" } });
        return;
      }
      const url = req.url ?? "/";
      if (req.method === "GET" && url === "/health") {
        json(200, { ok: true, pid: process.pid });
        return;
      }
      if (req.method === "GET" && url === "/status") {
        json(200, { ok: true, data: await this.handlers.status() });
        return;
      }
      if (req.method === "GET" && url === "/channels") {
        json(200, { ok: true, data: await this.handlers.channels() });
        return;
      }
      if (req.method === "POST" && url === "/send") {
        const body = await readJsonBody(req);
        const result = await this.handlers.send(body);
        json(200, result);
        return;
      }
      json(404, { ok: false, error: { code: "not_found", message: `unknown route ${req.method} ${url}` } });
    } catch (e) {
      json(500, { ok: false, error: { code: "internal_error", message: e instanceof Error ? e.message : String(e) } });
    }
  }

  async close(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
  }
}

function readJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > 10 * 1024 * 1024) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch (e) {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

export async function ipcRequest(
  info: DaemonInfo,
  method: "GET" | "POST",
  route: string,
  body?: unknown,
  timeoutMs = 120_000,
): Promise<any> {
  const res = await fetch(`http://127.0.0.1:${info.port}${route}`, {
    method,
    headers: {
      authorization: `Bearer ${info.token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { ok: false, error: { code: "bad_response", message: text.slice(0, 200) } };
  }
  if (!res.ok && data && typeof data === "object") return data;
  return data;
}
