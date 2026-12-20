import fs from "node:fs";
import fsp from "node:fs/promises";
import type { CdpPage } from "../../core/types.js";

const WebSocketImpl: any = (globalThis as any).WebSocket;

export interface CdpTarget {
  id: string;
  type: string;
  url: string;
  title?: string;
  webSocketDebuggerUrl?: string;
}

export async function listTargets(port: number): Promise<CdpTarget[]> {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`CDP /json/list failed: HTTP ${res.status}`);
  return (await res.json()) as CdpTarget[];
}

export async function createTarget(port: number, url: string): Promise<CdpTarget> {
  const res = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, {
    method: "PUT",
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`CDP /json/new failed: HTTP ${res.status}`);
  return (await res.json()) as CdpTarget;
}

export async function probeCdp(port: number, timeoutMs = 2000): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function connectCdp(wsUrl: string): Promise<CdpPage> {
  if (!WebSocketImpl) throw new Error("global WebSocket is not available (requires Node.js >= 22)");
  const ws = new WebSocketImpl(wsUrl);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP websocket connect timeout")), 10_000);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("CDP websocket connect failed"));
    };
  });

  let nextId = 0;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  const listeners = new Set<(ev: { method: string; params?: any }) => void>();

  ws.onmessage = (ev: any) => {
    let msg: any;
    try {
      msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)!;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result || {});
    } else if (msg.method) {
      for (const l of listeners) {
        try {
          l({ method: msg.method, params: msg.params });
        } catch {
          // ignore listener errors
        }
      }
    }
  };
  ws.onclose = () => {
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error("CDP websocket closed"));
    }
    pending.clear();
  };

  const send = (method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<any> =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
        timer,
      });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        pending.delete(id);
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      }
    });

  const evaluate = async <T = unknown>(expression: string, opts: { timeoutMs?: number } = {}): Promise<T> => {
    const r = await send(
      "Runtime.evaluate",
      { expression, awaitPromise: true, returnByValue: true },
      opts.timeoutMs ?? 30_000,
    );
    if (r.exceptionDetails) {
      const d = r.exceptionDetails.exception?.description || r.exceptionDetails.text || "evaluate error";
      throw new Error(d);
    }
    return r.result?.value as T;
  };

  const screenshot = async (filePath: string) => {
    const r = await send("Page.captureScreenshot", { format: "png" });
    const buf = Buffer.from(r.data, "base64");
    await fsp.mkdir(requireDir(filePath), { recursive: true });
    await fsp.writeFile(filePath, buf);
    return { path: filePath, bytes: buf.length };
  };

  const clickAt = async (x: number, y: number) => {
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  };

  const clickSelector = async (selector: string, opts: { index?: number } = {}) => {
    const rect = await evaluate<{ x: number; y: number; w: number; h: number } | null>(`(() => {
      const els = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const el = els[${opts.index ?? 0}];
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height };
    })()`);
    if (!rect) throw new Error(`selector not found: ${selector}[${opts.index ?? 0}]`);
    await clickAt(rect.x, rect.y);
    return rect;
  };

  const pressKey = async (key: string, opts: { modifiers?: number } = {}) => {
    const map: Record<string, { code: string; keyCode: number; text?: string }> = {
      Enter: { code: "Enter", keyCode: 13, text: "\r" },
      Tab: { code: "Tab", keyCode: 9 },
      Escape: { code: "Escape", keyCode: 27 },
      Backspace: { code: "Backspace", keyCode: 8 },
      a: { code: "KeyA", keyCode: 65 },
    };
    const k = map[key] ?? { code: key, keyCode: 0 };
    const base = {
      key,
      code: k.code,
      windowsVirtualKeyCode: k.keyCode,
      nativeVirtualKeyCode: k.keyCode,
      modifiers: opts.modifiers ?? 0,
    };
    await send("Input.dispatchKeyEvent", { type: "keyDown", ...base, ...(k.text ? { text: k.text } : {}) });
    await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  };

  const insertText = async (text: string) => {
    await send("Input.insertText", { text });
  };

  const setFileInput = async (selector: string, files: string[]) => {
    await send("DOM.enable");
    const doc = await send("DOM.getDocument", { depth: 1 });
    const node = await send("DOM.querySelector", { nodeId: doc.root.nodeId, selector });
    if (!node?.nodeId) throw new Error(`file input not found: ${selector}`);
    await send("DOM.setFileInputFiles", { nodeId: node.nodeId, files });
  };

  const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const close = () => {
    try {
      ws.close();
    } catch {
      // ignore
    }
  };

  await send("Page.enable").catch(() => {});
  return {
    send,
    evaluate,
    screenshot,
    clickAt,
    clickSelector,
    pressKey,
    insertText,
    setFileInput,
    wait,
    on: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    close,
  };
}

function requireDir(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return idx > 0 ? filePath.slice(0, idx) : ".";
}

export function screenshotName(prefix: string, ts = new Date()): string {
  const stamp = ts.toISOString().replace(/[-:.]/g, "").slice(0, 15);
  return `${prefix}-${stamp}.png`;
}

export function ensureFileExists(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}
