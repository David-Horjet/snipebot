import {
  ComputeBudgetProgram,
  VersionedTransaction,
  TransactionMessage,
  PublicKey,
} from "@solana/web3.js";
import { CONFIG, BUY_AMOUNT_LAMPORTS } from "./config.js";
import { connection, WALLET, WALLET_PUBKEY_STR } from "./wallet.js";
import { BoundedSet, fetchJson, log, sleep } from "./utils.js";
import { WSOL_MINT } from "./parser.js";

/** Never buy the same mint twice, across the whole process lifetime. */
const boughtMints = new BoundedSet(5_000);
/** Mints currently mid-flight, so two log events for one launch can't double-fire. */
const inFlight = new Set<string>();

/* ------------------------------------------------------------------ */
/* Jupiter types                                                       */
/* ------------------------------------------------------------------ */

interface JupQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  otherAmountThreshold: string;
  priceImpactPct: string;
  routePlan: Array<{ swapInfo: { label?: string; ammKey: string } }>;
  [k: string]: unknown;
}

interface JupSwapResponse {
  swapTransaction: string;
  lastValidBlockHeight?: number;
}

/** Only the paid tier needs a key; the default lite endpoint is keyless. */
const JUP_HEADERS: Record<string, string> = CONFIG.JUPITER_API_KEY
  ? { "x-api-key": CONFIG.JUPITER_API_KEY }
  : {};

/* ------------------------------------------------------------------ */
/* quote                                                               */
/* ------------------------------------------------------------------ */

/**
 * Poll Jupiter for a route into the fresh mint.
 *
 * A brand-new pool is not in Jupiter's route cache the instant it is created;
 * it typically shows up within a few hundred ms to a couple of seconds. We poll
 * tightly (default 250ms, up to 40 attempts = ~10s) rather than backing off,
 * because every attempt that fails costs us nothing but the first that succeeds
 * is the buy.
 */
async function getQuote(mint: string): Promise<JupQuote> {
  const url =
    `${CONFIG.JUPITER_API}/quote` +
    `?inputMint=${WSOL_MINT}` +
    `&outputMint=${mint}` +
    `&amount=${BUY_AMOUNT_LAMPORTS.toString()}` +
    `&slippageBps=${CONFIG.SLIPPAGE_BPS}` +
    `&onlyDirectRoutes=true` +
    `&asLegacyTransaction=false`;

  for (let attempt = 1; attempt <= CONFIG.QUOTE_MAX_ATTEMPTS; attempt++) {
    try {
      const q = await fetchJson<JupQuote>(url, {
        timeoutMs: 2500,
        headers: JUP_HEADERS,
      });
      if (q && q.outAmount && BigInt(q.outAmount) > 0n) {
        const venue = q.routePlan?.[0]?.swapInfo?.label ?? "unknown";
        log.ok(
          `Route found in ${attempt} attempt(s) via ${venue} — out=${q.outAmount} impact=${Number(q.priceImpactPct ?? 0).toFixed(4)}`
        );
        return q;
      }
    } catch {
      /* route not indexed yet — keep hammering */
    }
    if (attempt < CONFIG.QUOTE_MAX_ATTEMPTS) await sleep(CONFIG.QUOTE_RETRY_DELAY_MS);
  }
  throw new Error(
    `no Jupiter route for ${mint} after ${CONFIG.QUOTE_MAX_ATTEMPTS} attempts`
  );
}

/* ------------------------------------------------------------------ */
/* swap tx build                                                       */
/* ------------------------------------------------------------------ */

/**
 * Ask Jupiter to build the swap transaction. We let Jupiter set the priority fee
 * via `prioritizationFeeLamports` and also request its own compute-unit estimate,
 * then we rewrite the compute budget instructions ourselves so that
 * PRIORITY_FEE_MICROLAMPORTS from .env is authoritative.
 */
async function buildSwapTx(quote: JupQuote): Promise<VersionedTransaction> {
  const body = {
    quoteResponse: quote,
    userPublicKey: WALLET_PUBKEY_STR,
    wrapAndUnwrapSol: true,
    dynamicComputeUnitLimit: false,
    // We override these below; ask Jupiter not to add its own.
    prioritizationFeeLamports: 0,
    asLegacyTransaction: false,
  };

  const res = await fetchJson<JupSwapResponse>(`${CONFIG.JUPITER_API}/swap`, {
    method: "POST",
    headers: { "content-type": "application/json", ...JUP_HEADERS },
    body: JSON.stringify(body),
    timeoutMs: 4000,
  });

  const raw = Buffer.from(res.swapTransaction, "base64");
  const tx = VersionedTransaction.deserialize(raw);
  return applyComputeBudget(tx);
}

/**
 * Replace/insert ComputeBudget instructions on an already-built versioned tx.
 *
 * We decompile against the transaction's own address lookup tables, strip any
 * existing ComputeBudget instructions, prepend ours, and recompile. This keeps
 * Jupiter's ALTs intact (dropping them would blow the 1232-byte tx size limit).
 */
async function applyComputeBudget(
  tx: VersionedTransaction
): Promise<VersionedTransaction> {
  const lookupKeys = tx.message.addressTableLookups.map((l) => l.accountKey);

  const lookupTables = lookupKeys.length
    ? (
        await Promise.all(
          lookupKeys.map((k) =>
            connection.getAddressLookupTable(k).then((r) => r.value)
          )
        )
      ).filter((v): v is NonNullable<typeof v> => v !== null)
    : [];

  const decompiled = TransactionMessage.decompile(tx.message, {
    addressLookupTableAccounts: lookupTables,
  });

  const cbProgram = ComputeBudgetProgram.programId.toBase58();
  const withoutCb = decompiled.instructions.filter(
    (ix) => ix.programId.toBase58() !== cbProgram
  );

  decompiled.instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({
      units: CONFIG.COMPUTE_UNIT_LIMIT,
    }),
    ComputeBudgetProgram.setComputeUnitPrice({
      microLamports: CONFIG.PRIORITY_FEE_MICROLAMPORTS,
    }),
    ...withoutCb,
  ];

  const rebuilt = new VersionedTransaction(
    decompiled.compileToV0Message(lookupTables)
  );
  return rebuilt;
}

/* ------------------------------------------------------------------ */
/* send                                                                */
/* ------------------------------------------------------------------ */

/**
 * Fire the transaction. skipPreflight is ON — preflight simulation costs a full
 * RPC round-trip and would reject on a pool that is one slot too young.
 * maxRetries 0 because we drive our own resend loop below.
 */
async function sendNow(tx: VersionedTransaction): Promise<string> {
  const raw = tx.serialize();
  return connection.sendRawTransaction(raw, {
    skipPreflight: true,
    maxRetries: 0,
    preflightCommitment: "processed",
  });
}

/**
 * Rebroadcast the same signed transaction a few times. Free-tier RPCs drop
 * transactions under load; resending the identical blob is idempotent (same
 * signature) and materially improves landing rate.
 */
function rebroadcast(tx: VersionedTransaction, times = 6, everyMs = 400): void {
  const raw = tx.serialize();
  let n = 0;
  const timer = setInterval(() => {
    if (++n > times) return clearInterval(timer);
    connection
      .sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 })
      .catch(() => {});
  }, everyMs);
  timer.unref?.();
}

/* ------------------------------------------------------------------ */
/* public entry                                                        */
/* ------------------------------------------------------------------ */

export interface BuyResult {
  mint: string;
  signature?: string;
  confirmed: boolean;
  error?: string;
}

export async function buy(
  mint: string,
  ctx: { pool?: string; program?: string; programName?: string }
): Promise<BuyResult> {
  if (boughtMints.has(mint) || inFlight.has(mint)) {
    log.warn(`Skipping ${mint} — already bought or in flight`);
    return { mint, confirmed: false, error: "duplicate" };
  }
  inFlight.add(mint);

  try {
    new PublicKey(mint); // reject garbage before spending a round-trip
  } catch {
    inFlight.delete(mint);
    return { mint, confirmed: false, error: "invalid mint" };
  }

  const t0 = Date.now();

  try {
    if (CONFIG.DRY_RUN) {
      log.warn(`DRY_RUN — would buy ${CONFIG.BUY_AMOUNT_SOL} SOL of ${mint}`);
      const q = await getQuote(mint);
      log.info(`DRY_RUN quote: out=${q.outAmount} via ${q.routePlan?.[0]?.swapInfo?.label}`);
      return { mint, confirmed: false, error: "dry-run" };
    }

    log.hot(
      `Submitting buy — ${CONFIG.BUY_AMOUNT_SOL} SOL → ${mint} (pool=${ctx.pool ?? "?"} program=${ctx.programName ?? ctx.program ?? "?"})`
    );

    const quote = await getQuote(mint);
    const tx = await buildSwapTx(quote);

    tx.sign([WALLET]);

    const signature = await sendNow(tx);
    // Mark as bought the moment it is broadcast, not after confirmation —
    // otherwise a second log event could fire a duplicate while we wait.
    boughtMints.add(mint);

    log.ok(`Buy submitted in ${Date.now() - t0}ms`);
    log.ok(`Signature: ${signature}`);
    log.info(`https://solscan.io/tx/${signature}`);

    rebroadcast(tx);

    // Confirmation is observed but never blocks the next detection.
    confirmInBackground(signature, mint);

    return { mint, signature, confirmed: false };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    log.err(`Buy failed for ${mint}: ${msg}`);
    return { mint, confirmed: false, error: msg };
  } finally {
    inFlight.delete(mint);
  }
}

function confirmInBackground(signature: string, mint: string): void {
  const started = Date.now();
  const poll = async () => {
    for (let i = 0; i < 40; i++) {
      try {
        const st = await connection.getSignatureStatuses([signature]);
        const s = st.value[0];
        if (s) {
          if (s.err) {
            log.err(
              `Buy for ${mint} FAILED on-chain: ${JSON.stringify(s.err)} (${signature})`
            );
            return;
          }
          if (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized") {
            log.ok(
              `Confirmed (${s.confirmationStatus}) in ${Date.now() - started}ms — ${signature}`
            );
            return;
          }
        }
      } catch {
        /* transient — keep polling */
      }
      await sleep(500);
    }
    log.warn(`Buy ${signature} not confirmed within 20s — check Solscan.`);
  };
  void poll();
}

export function alreadyBought(mint: string): boolean {
  return boughtMints.has(mint) || inFlight.has(mint);
}
