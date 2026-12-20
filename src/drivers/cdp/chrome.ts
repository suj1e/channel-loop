import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ChannelError, sleep } from "../../core/errors.js";
import type { BrowserCdpConfig, Logger } from "../../core/types.js";
import { probeCdp } from "./client.js";

export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function which(cmd: string): string | null {
  try {
    const r = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { encoding: "utf8" });
    if (r.status === 0) {
      const line = (r.stdout || "").split(/\r?\n/).find((l) => l.trim());
      return line ? line.trim() : null;
    }
  } catch {
    // ignore
  }
  return null;
}

function findChromeForTesting(): string[] {
  const out: string[] = [];
  const roots = [
    path.join(os.homedir(), ".omp", "puppeteer", "chrome"),
    path.join(os.homedir(), ".cache", "puppeteer", "chrome"),
  ];
  for (const root of roots) {
    try {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root)) {
        const base = path.join(root, entry);
        const candidates = [
          path.join(
            base,
            "chrome-mac-arm64",
            "Google Chrome for Testing.app",
            "Contents",
            "MacOS",
            "Google Chrome for Testing",
          ),
          path.join(
            base,
            "chrome-mac-x64",
            "Google Chrome for Testing.app",
            "Contents",
            "MacOS",
            "Google Chrome for Testing",
          ),
          path.join(base, "chrome-linux64", "chrome"),
          path.join(base, "chrome-linux", "chrome"),
          path.join(base, "chrome-win64", "chrome.exe"),
          path.join(base, "chrome-win", "chrome.exe"),
        ];
        for (const c of candidates) if (fs.existsSync(c)) out.push(c);
      }
    } catch {
      // ignore permission errors
    }
  }
  return out;
}

export function findChrome(chromePath: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (chromePath && chromePath !== "auto") {
    const expanded = expandHome(chromePath);
    if (expanded.includes("/") || expanded.includes("\\")) return fs.existsSync(expanded) ? expanded : null;
    return which(expanded);
  }
  const envPath = env.CHANNEL_LOOP_CHROME || env.CHROME_PATH;
  if (envPath) {
    const expanded = expandHome(envPath);
    if (fs.existsSync(expanded)) return expanded;
  }
  const candidates: string[] = [];
  if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    );
    candidates.push(...findChromeForTesting());
  } else if (process.platform === "linux") {
    for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "brave-browser"]) {
      const p = which(name);
      if (p) candidates.push(p);
    }
    if (fs.existsSync("/usr/bin/chromium")) candidates.push("/usr/bin/chromium");
  } else if (process.platform === "win32") {
    candidates.push(
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files\\Chromium\\Application\\chrome.exe",
    );
  }
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      // ignore
    }
  }
  return null;
}

export function buildLaunchArgs(cfg: BrowserCdpConfig): string[] {
  const profileDir = expandHome(cfg.profileDir);
  const args: string[] = [];
  if (cfg.headless) args.push("--headless=new");
  args.push(
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${cfg.cdpPort}`,
    "--remote-allow-origins=*",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-background-timer-throttling",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-dev-shm-usage",
    "--disable-breakpad",
    "--disable-crash-reporter",
    "--disable-hang-monitor",
    "--disable-infobars",
    "--disable-sync",
    "--mute-audio",
    "--hide-scrollbars",
    "--no-sandbox",
    "--disable-setuid-sandbox",
    "--disable-blink-features=AutomationControlled",
    "--window-size=1365,856",
  );
  if (process.platform === "darwin") {
    args.push("--password-store=basic", "--use-mock-keychain");
  }
  for (const extra of cfg.launchArgs) if (!args.includes(extra)) args.push(extra);
  args.push(cfg.url);
  return args;
}

export async function ensureChromeRunning(cfg: BrowserCdpConfig, logger: Logger, logsDir?: string): Promise<boolean> {
  if (await probeCdp(cfg.cdpPort)) return true;
  if (!cfg.autoLaunch) return false;
  const bin = findChrome(cfg.chromePath);
  if (!bin) {
    throw new ChannelError(
      "chrome_not_found",
      "Chrome/Chromium binary not found. Set driverConfig.chromePath or CHANNEL_LOOP_CHROME.",
      { retryable: false },
    );
  }
  const profileDir = expandHome(cfg.profileDir);
  fs.mkdirSync(profileDir, { recursive: true });
  const args = buildLaunchArgs(cfg);
  logger.info("chrome.launch", { bin, port: cfg.cdpPort, profileDir });
  let stdio: any = "ignore";
  let logFd: number | null = null;
  if (logsDir) {
    try {
      fs.mkdirSync(logsDir, { recursive: true });
      logFd = fs.openSync(path.join(logsDir, `chrome-${cfg.cdpPort}.log`), "a");
      stdio = ["ignore", logFd, logFd];
    } catch {
      stdio = "ignore";
    }
  }
  try {
    const child = spawn(bin, args, {
      detached: true,
      stdio,
      cwd: os.homedir(),
    });
    child.unref();
  } finally {
    if (logFd !== null) {
      try {
        fs.closeSync(logFd);
      } catch {}
    }
  }
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (await probeCdp(cfg.cdpPort)) return true;
  }
  throw new ChannelError("chrome_start_timeout", `Chrome did not expose CDP on port ${cfg.cdpPort} within 30s`, {
    retryable: true,
  });
}
