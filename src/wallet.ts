import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { CONFIG } from "./config.js";
import { log } from "./utils.js";

/* ------------------------------------------------------------------ */
/* keypair                                                             */
/* ------------------------------------------------------------------ */

function decodeSecret(raw: string): Uint8Array {
  const s = raw.trim();

  // Format 1: JSON byte array, e.g. `[12,34,...]` (solana-keygen output).
  if (s.startsWith("[")) {
    const arr = JSON.parse(s) as number[];
    return Uint8Array.from(arr);
  }

  // Format 2: base58 (Phantom / Solflare export).
  return bs58.decode(s);
}

function loadKeypair(): Keypair {
  const bytes = decodeSecret(CONFIG.PRIVATE_KEY);
  if (bytes.length === 64) return Keypair.fromSecretKey(bytes);
  if (bytes.length === 32) return Keypair.fromSeed(bytes);
  throw new Error(
    `PRIVATE_KEY decoded to ${bytes.length} bytes; expected 32 or 64`
  );
}

/** Loaded once at import. Reused for every signature — never re-derived. */
export const WALLET: Keypair = loadKeypair();
export const WALLET_PUBKEY: PublicKey = WALLET.publicKey;
export const WALLET_PUBKEY_STR: string = WALLET_PUBKEY.toBase58();

/* ------------------------------------------------------------------ */
/* connections                                                         */
/* ------------------------------------------------------------------ */

/**
 * HTTP connection used for reads and sendRawTransaction.
 * `processed` everywhere — we never want to wait for confirmation depth on a snipe.
 * Keep-alive is on by default in undici/Node 18+, so the TLS handshake is paid once.
 */
export const connection = new Connection(CONFIG.RPC_HTTP, {
  commitment: "processed",
  disableRetryOnRateLimit: false,
  confirmTransactionInitialTimeout: 30_000,
});

/**
 * Separate connection carrying the WebSocket subscription.
 * Kept apart from the HTTP one so a socket reconnect storm can never interfere
 * with the send path.
 */
export const wsConnection = new Connection(CONFIG.RPC_HTTP, {
  commitment: "processed",
  wsEndpoint: CONFIG.RPC_WS,
});

export async function preflightWallet(): Promise<void> {
  const lamports = await connection.getBalance(WALLET_PUBKEY, "processed");
  const sol = lamports / 1e9;
  log.info(`Wallet: ${WALLET_PUBKEY_STR}`);
  log.info(`Balance: ${sol.toFixed(6)} SOL`);
  if (sol < CONFIG.BUY_AMOUNT_SOL + 0.01) {
    log.warn(
      `Balance is below BUY_AMOUNT_SOL (${CONFIG.BUY_AMOUNT_SOL}) + fee headroom. Buys will fail.`
    );
  }
}
