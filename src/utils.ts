import { appendFile } from "node:fs/promises";
import { CONFIG } from "./config.js";

/* ------------------------------------------------------------------ */
/* logging                                                             */
/* ------------------------------------------------------------------ */

const t0 = Date.now();

function stamp(): string {
  const ms = Date.now() - t0;
  return `[${(ms / 1000).toFixed(3)}s]`;
}

export const log = {
  info: (...a: unknown[]) => console.log(stamp(), ...a),
  ok: (...a: unknown[]) => console.log(stamp(), "\x1b[32m✓\x1b[0m", ...a),
  warn: (...a: unknown[]) => console.warn(stamp(), "\x1b[33m!\x1b[0m", ...a),
  err: (...a: unknown[]) => console.error(stamp(), "\x1b[31m✗\x1b[0m", ...a),
  hot: (...a: unknown[]) => console.log(stamp(), "\x1b[35m»\x1b[0m", ...a),
};

/** Monotonic high-resolution milliseconds, for latency accounting. */
export function now(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

export function hrMs(startNs: bigint): string {
  return `${Number(process.hrtime.bigint() - startNs) / 1e6}ms`.replace(
    /(\.\d{2})\d+/,
    "$1"
  );
}

/* ------------------------------------------------------------------ */
/* async helpers                                                       */
/* ------------------------------------------------------------------ */

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Retry a transient operation. Fixed short delay by default — for a sniper,
 * exponential backoff is the wrong shape: we would rather hammer for 3 seconds
 * and give up than politely wait while the launch candle prints.
 */
export async function retry<T>(
  fn: (attempt: number) => Promise<T>,
  opts: { attempts: number; delayMs: number; label?: string }
): Promise<T> {
  let lastErr: unknown;
  for (let i = 1; i <= opts.attempts; i++) {
    try {
      return await fn(i);
    } catch (e) {
      lastErr = e;
      if (i < opts.attempts) await sleep(opts.delayMs);
    }
  }
  throw new Error(
    `${opts.label ?? "operation"} failed after ${opts.attempts} attempts: ${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`
  );
}

/* ------------------------------------------------------------------ */
/* dedupe caches                                                       */
/* ------------------------------------------------------------------ */

/**
 * Bounded insertion-ordered set. Used for signature dedupe (the WS can and does
 * replay logs) and for mint dedupe (never buy the same token twice).
 */
export class BoundedSet {
  private readonly set = new Set<string>();
  constructor(private readonly max: number) {}

  /** Returns true if the value was newly added (i.e. NOT seen before). */
  add(v: string): boolean {
    if (this.set.has(v)) return false;
    this.set.add(v);
    if (this.set.size > this.max) {
      const oldest = this.set.values().next();
      if (!oldest.done) this.set.delete(oldest.value);
    }
    return true;
  }

  has(v: string): boolean {
    return this.set.has(v);
  }
}

/* ------------------------------------------------------------------ */
/* forensic dump                                                       */
/* ------------------------------------------------------------------ */

/**
 * Append a JSON line to launch.json (JSONL). Fire-and-forget: disk IO must never
 * sit in front of a buy. Errors are logged, never thrown.
 */
export function dumpAsync(record: unknown): void {
  const line = JSON.stringify(record, jsonSafe) + "\n";
  appendFile(CONFIG.LAUNCH_DUMP_FILE, line, "utf8").catch((e) =>
    log.warn(`could not write ${CONFIG.LAUNCH_DUMP_FILE}:`, e?.message ?? e)
  );
}

/** JSON.stringify replacer: BigInt and Uint8Array/Buffer are common in web3 payloads. */
function jsonSafe(_k: string, v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (v instanceof Uint8Array) return Buffer.from(v).toString("base64");
  return v;
}

/* ------------------------------------------------------------------ */
/* fetch with timeout                                                  */
/* ------------------------------------------------------------------ */

export async function fetchJson<T>(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {}
): Promise<T> {
  const { timeoutMs = 4000, ...rest } = init;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...rest, signal: ac.signal });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    return JSON.parse(text) as T;
  } finally {
    clearTimeout(timer);
  }
}
