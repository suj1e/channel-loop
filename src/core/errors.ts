export class ChannelError extends Error {
  code: string;
  retryable: boolean;
  constructor(code: string, message: string, opts: { retryable?: boolean } = {}) {
    super(message);
    this.name = "ChannelError";
    this.code = code;
    this.retryable = opts.retryable ?? false;
  }
}

export function errorCode(err: unknown): string {
  if (err && typeof err === "object" && "code" in err && typeof (err as any).code === "string") {
    return (err as any).code;
  }
  return "unknown_error";
}

export function isRetryable(err: unknown): boolean {
  if (err && typeof err === "object" && typeof (err as any).retryable === "boolean") {
    return (err as any).retryable;
  }
  return true;
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const prev = this.tail;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function nextBackoff(prevMs: number, baseMs = 1000, maxMs = 30000): number {
  if (!prevMs) return baseMs;
  return Math.min(maxMs, prevMs * 2);
}
