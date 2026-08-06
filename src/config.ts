import "dotenv/config";
import { PublicKey } from "@solana/web3.js";

function req(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return v.trim();
}

function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (v === undefined || !v.trim()) return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Env var ${name} is not a number: ${v}`);
  return n;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || !v.trim()) return fallback;
  return /^(1|true|yes|on)$/i.test(v.trim());
}

const RPC_HTTP = req("RPC_HTTP");
const RPC_WS = req("RPC_WS");
const WATCHED_WALLET_RAW = req("WATCHED_WALLET");

let WATCHED_WALLET: PublicKey;
try {
  WATCHED_WALLET = new PublicKey(WATCHED_WALLET_RAW);
} catch {
  throw new Error(`WATCHED_WALLET is not a valid base58 pubkey: ${WATCHED_WALLET_RAW}`);
}

export const CONFIG = {
  RPC_HTTP,
  RPC_WS,
  PRIVATE_KEY: req("PRIVATE_KEY"),
  WATCHED_WALLET,
  WATCHED_WALLET_STR: WATCHED_WALLET.toBase58(),

  BUY_AMOUNT_SOL: num("BUY_AMOUNT_SOL", 0.25),
  SLIPPAGE_BPS: Math.round(num("SLIPPAGE_BPS", 1500)),
  PRIORITY_FEE_MICROLAMPORTS: Math.round(num("PRIORITY_FEE_MICROLAMPORTS", 100_000)),
  COMPUTE_UNIT_LIMIT: Math.round(num("COMPUTE_UNIT_LIMIT", 400_000)),

  // How long to keep retrying Jupiter route lookups for a fresh mint.
  // A brand-new pool can take a moment to appear in Jupiter's route cache.
  QUOTE_MAX_ATTEMPTS: Math.round(num("QUOTE_MAX_ATTEMPTS", 40)),
  QUOTE_RETRY_DELAY_MS: Math.round(num("QUOTE_RETRY_DELAY_MS", 250)),

  // Transaction fetch retries: the tx is usually not yet queryable at `processed`
  // the very instant its logs arrive.
  TX_FETCH_MAX_ATTEMPTS: Math.round(num("TX_FETCH_MAX_ATTEMPTS", 12)),
  TX_FETCH_RETRY_DELAY_MS: Math.round(num("TX_FETCH_RETRY_DELAY_MS", 120)),

  // Free, keyless Jupiter tier. Use https://api.jup.ag/swap/v1 with JUPITER_API_KEY
  // if you have a paid plan (higher rate limits = more quote attempts per second).
  JUPITER_API: (process.env.JUPITER_API || "https://lite-api.jup.ag/swap/v1").replace(/\/+$/, ""),
  JUPITER_API_KEY: (process.env.JUPITER_API_KEY || "").trim(),

  LAUNCH_DUMP_FILE: process.env.LAUNCH_DUMP_FILE || "launch.json",

  // Safety switch: parse + log everything but never actually submit a buy.
  DRY_RUN: bool("DRY_RUN", false),
} as const;

export const LAMPORTS_PER_SOL_BI = 1_000_000_000n;
export const BUY_AMOUNT_LAMPORTS = BigInt(
  Math.round(CONFIG.BUY_AMOUNT_SOL * 1_000_000_000)
);
