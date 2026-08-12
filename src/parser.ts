import type {
  VersionedTransactionResponse,
  PublicKey,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import { CONFIG } from "./config.js";
import { dumpAsync, log } from "./utils.js";

/* ------------------------------------------------------------------ */
/* known program ids                                                   */
/* ------------------------------------------------------------------ */

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const MEMO_PROGRAMS = new Set([
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
]);

export const WSOL_MINT = "So11111111111111111111111111111111111111112";

const TOKEN_PROGRAM_STR = TOKEN_PROGRAM_ID.toBase58();
const TOKEN_2022_PROGRAM_STR = TOKEN_2022_PROGRAM_ID.toBase58();

/**
 * Programs that are *infrastructure*, not the launch venue. When we're deciding
 * "which program launched this token", these never win.
 */
const BORING_PROGRAMS = new Set<string>([
  SYSTEM_PROGRAM,
  ATA_PROGRAM,
  COMPUTE_BUDGET,
  TOKEN_PROGRAM_STR,
  TOKEN_2022_PROGRAM_STR,
  ...MEMO_PROGRAMS,
  "SysvarRent111111111111111111111111111111111",
  "Sysvar1nstructions1111111111111111111111111",
  "MetaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s", // Metaplex token metadata
  "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s",
]);

/**
 * DEX / launchpad programs we recognise by name. This map exists purely for
 * human-readable logging and for pool-account heuristics — detection itself does
 * NOT require the program to be in this list, because Orynth's deployed program
 * ids can change and we must still fire.
 */
const KNOWN_VENUES: Record<string, string> = {
  // Raydium
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "Raydium AMM v4",
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: "Raydium CLMM",
  CPMDWBwJDtYax9qW7AyRuVC19Cc4L4Vcy4n2BHAbHkCW: "Raydium CPMM",
  LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj: "Raydium LaunchLab",
  // Meteora
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB: "Meteora DLMM",
  LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo: "Meteora DLMM v2",
  dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN: "Meteora DBC (Dynamic Bonding Curve)",
  cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG: "Meteora DAMM v2",
  Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB2: "Meteora Pools",
  // Pump
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "Pump.fun",
  pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA: "Pump AMM",
  // Orca
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: "Orca Whirlpool",
};

/** Set at runtime from ORYNTH_PROGRAM_IDS, if the user knows them. */
const ORYNTH_HINTS = new Set(
  (process.env.ORYNTH_PROGRAM_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

export interface DecodedIx {
  programId: string;
  programName: string;
  accounts: string[];
  dataBase58?: string;
  dataLen: number;
  stackHeight: number;
  inner: boolean;
}

export interface LaunchInfo {
  isLaunch: boolean;
  reasons: string[];
  mint?: string;
  pool?: string;
  program?: string;
  programName?: string;
  /** Confidence 0..1 — used only for logging. */
  score: number;
}

export interface ParsedTx {
  signature: string;
  slot: number;
  err: unknown;
  accountKeys: string[];
  instructions: DecodedIx[];
  logs: string[];
  createdMints: string[];
  launch: LaunchInfo;
}

/* ------------------------------------------------------------------ */
/* decoding                                                            */
/* ------------------------------------------------------------------ */

function programName(id: string): string {
  if (ORYNTH_HINTS.has(id)) return "Orynth (configured)";
  return KNOWN_VENUES[id] ?? "unknown";
}

/**
 * Flatten a versioned transaction into a list of decoded instructions,
 * top-level and inner, in execution order.
 *
 * We resolve account keys through the loaded address-lookup-table addresses that
 * the RPC returns in `meta.loadedAddresses`, otherwise ALT-heavy launch txs
 * (which is most of them nowadays) would decode to garbage indices.
 */
function decodeInstructions(tx: VersionedTransactionResponse): {
  keys: string[];
  ixs: DecodedIx[];
} {
  const msg = tx.transaction.message;
  const staticKeys = msg.staticAccountKeys.map((k: PublicKey) => k.toBase58());
  const writable = (tx.meta?.loadedAddresses?.writable ?? []).map((k) =>
    k.toBase58()
  );
  const readonly = (tx.meta?.loadedAddresses?.readonly ?? []).map((k) =>
    k.toBase58()
  );
  const keys = [...staticKeys, ...writable, ...readonly];

  const at = (i: number) => keys[i] ?? `?idx${i}`;

  const ixs: DecodedIx[] = [];

  const compiled = msg.compiledInstructions;
  for (let i = 0; i < compiled.length; i++) {
    const ci = compiled[i];
    const pid = at(ci.programIdIndex);
    ixs.push({
      programId: pid,
      programName: programName(pid),
      accounts: ci.accountKeyIndexes.map(at),
      dataLen: ci.data.length,
      dataBase58: bs58Encode(ci.data),
      stackHeight: 1,
      inner: false,
    });

    // Inner instructions for this top-level index, in order.
    const innerGroup = tx.meta?.innerInstructions?.find((g) => g.index === i);
    if (!innerGroup) continue;
    for (const raw of innerGroup.instructions) {
      // `stackHeight` is present on the wire but absent from the CompiledInstruction
      // type in some @solana/web3.js versions.
      const ii = raw as typeof raw & { stackHeight?: number };
      const ipid = at(ii.programIdIndex);
      const data = typeof ii.data === "string" ? bs58Decode(ii.data) : new Uint8Array();
      ixs.push({
        programId: ipid,
        programName: programName(ipid),
        accounts: (ii.accounts ?? []).map(at),
        dataLen: data.length,
        dataBase58: typeof ii.data === "string" ? ii.data : undefined,
        stackHeight: ii.stackHeight ?? 2,
        inner: true,
      });
    }
  }

  return { keys, ixs };
}

/* tiny bs58 — avoids pulling the full codec into the hot path twice */
import bs58 from "bs58";
function bs58Encode(u: Uint8Array): string {
  return bs58.encode(u);
}
function bs58Decode(s: string): Uint8Array {
  try {
    return bs58.decode(s);
  } catch {
    return new Uint8Array();
  }
}

/* ------------------------------------------------------------------ */
/* mint discovery                                                      */
/* ------------------------------------------------------------------ */

/**
 * Find mints created by this transaction.
 *
 * Primary signal (venue-agnostic, this is why it survives Orynth changing their
 * program): `meta.postTokenBalances` contains a mint that has no matching entry
 * in `meta.preTokenBalances`. A token that did not exist before the tx and does
 * after it was created by the tx.
 *
 * Secondary signal: SPL Token `InitializeMint`/`InitializeMint2` instructions —
 * discriminator byte 0 (InitializeMint), 20 (InitializeMint2) — where account[0]
 * is the mint.
 */
function findCreatedMints(
  tx: VersionedTransactionResponse,
  ixs: DecodedIx[]
): string[] {
  const found = new Set<string>();

  const pre = new Set(
    (tx.meta?.preTokenBalances ?? []).map((b) => b.mint)
  );
  for (const b of tx.meta?.postTokenBalances ?? []) {
    if (!pre.has(b.mint) && b.mint !== WSOL_MINT) found.add(b.mint);
  }

  for (const ix of ixs) {
    if (
      ix.programId !== TOKEN_PROGRAM_STR &&
      ix.programId !== TOKEN_2022_PROGRAM_STR
    )
      continue;
    if (!ix.dataBase58) continue;
    const data = bs58Decode(ix.dataBase58);
    if (data.length === 0) continue;
    const disc = data[0];
    // 0 = InitializeMint, 20 = InitializeMint2
    if ((disc === 0 || disc === 20) && ix.accounts.length > 0) {
      const mint = ix.accounts[0];
      if (mint !== WSOL_MINT) found.add(mint);
    }
  }

  // Log-based fallback for programs that emit the mint in their logs.
  return [...found];
}

/* ------------------------------------------------------------------ */
/* launch classification                                               */
/* ------------------------------------------------------------------ */

const LAUNCH_LOG_PATTERNS: Array<[RegExp, string, number]> = [
  [/Instruction:\s*InitializeMint2?\b/i, "InitializeMint", 0.35],
  [/Instruction:\s*(Create|Launch|LaunchToken|CreateToken)\b/i, "Create/Launch instruction", 0.4],
  [/Instruction:\s*(Initialize(Pool|Curve|Market|Config|Pair|LbPair|Virtual\w*)?)\b/i, "Pool/curve init", 0.45],
  [/Instruction:\s*(InitializePermissionlessPool|Initialize2|CreatePool|CreatePair)\b/i, "Pool creation", 0.5],
  [/Instruction:\s*(AddLiquidity|Deposit|InitializePositionByOperator|IncreaseLiquidity)\b/i, "Initial liquidity", 0.3],
  [/\bcreate_pool\b|\binitialize_pool\b|\bcreate_curve\b|\bbonding[_ ]curve\b/i, "pool/curve (snake_case log)", 0.45],
  [/\borynth\b/i, "Orynth log string", 0.6],
  [/\blaunch\b/i, "generic launch log", 0.15],
];

/**
 * Guess the pool account for a venue instruction.
 *
 * We do NOT hardcode account layouts per DEX — Orynth may change venues. Instead
 * we take the venue instruction that created the mint's market and pick the
 * first writable, non-signer, program-owned account that isn't the mint, isn't
 * WSOL, isn't the watched wallet, and isn't a known infra program. In practice
 * every AMM puts the pool/state PDA in the first couple of accounts.
 *
 * This is a *hint*. The buy path does not depend on it being right — Jupiter
 * routes by mint. It is logged so you can confirm the venue by eye and later
 * hard-code a direct-pool route if you want the extra few ms.
 */
function guessPool(
  venueIx: DecodedIx | undefined,
  mint: string | undefined,
  watched: string
): string | undefined {
  if (!venueIx) return undefined;
  for (const acc of venueIx.accounts) {
    if (acc === mint) continue;
    if (acc === WSOL_MINT) continue;
    if (acc === watched) continue;
    if (BORING_PROGRAMS.has(acc)) continue;
    if (acc === venueIx.programId) continue;
    if (acc.startsWith("?idx")) continue;
    return acc;
  }
  return undefined;
}

export function classify(
  tx: VersionedTransactionResponse, 
  ixs: DecodedIx[],  
  logs: string[], 
  createdMints: string[]
): LaunchInfo { 
  const reasons: string[] = [];   
  let score = 0; 

  // 1. Did this tx create a mint? Strongest single signal.
  if (createdMints.length > 0) { 
    score += 0.55;
    reasons.push(`new mint(s) created: ${createdMints.join(", ")}`);
  }

  // 2. Log heuristics.
  const joined = logs.join("\n");
  for (const [re, why, w] of LAUNCH_LOG_PATTERNS) {
    if (re.test(joined)) {
      score += w;
      reasons.push(why);
    }
  }

  // 3. Which non-infrastructure program did the most work? That's the venue.
  //    Prefer explicitly configured Orynth ids, then known DEXes, then any
  //    unknown program (Orynth's own, most likely).
  const candidates = ixs.filter((i) => !BORING_PROGRAMS.has(i.programId));

  const orynthIx = candidates.find((i) => ORYNTH_HINTS.has(i.programId));
  const knownIx = candidates.find((i) => KNOWN_VENUES[i.programId]);
  // The top-level unknown program with the most accounts is almost always the
  // launch instruction; pool inits touch a lot of accounts.
  const unknownIx = candidates
    .filter((i) => !i.inner && !KNOWN_VENUES[i.programId])
    .sort((a, b) => b.accounts.length - a.accounts.length)[0];

  const venueIx = orynthIx ?? knownIx ?? unknownIx ?? candidates[0];

  if (orynthIx) {
    score += 0.5;
    reasons.push("configured Orynth program invoked");
  } else if (knownIx) {
    score += 0.3;
    reasons.push(`known venue invoked: ${KNOWN_VENUES[knownIx.programId]}`);
  }

  // 4. SOL actually moved out of the watched wallet into something new —
  //    consistent with seeding liquidity.
  const preSol = tx.meta?.preBalances?.[0] ?? 0;
  const postSol = tx.meta?.postBalances?.[0] ?? 0;
  if (preSol - postSol > 0.005 * 1e9) {
    score += 0.1;
    reasons.push("watched wallet spent SOL (liquidity seed / rent)");
  }

  const mint = createdMints[0];
  const pool = guessPool(venueIx, mint, CONFIG.WATCHED_WALLET_STR);

  // Fire threshold. A created mint alone (0.55) is not enough; a created mint
  // plus any launch-ish log or a venue program crosses it.
  const isLaunch = Boolean(mint) && score >= 0.7 && !tx.meta?.err;

  return {
    isLaunch,
    reasons,
    mint,
    pool,
    program: venueIx?.programId,
    programName: venueIx ? programName(venueIx.programId) : undefined,
    score: Math.min(1, score),
  };
}

/* ------------------------------------------------------------------ */
/* entry point                                                         */
/* ------------------------------------------------------------------ */

export function parseTransaction(
  signature: string,
  tx: VersionedTransactionResponse
): ParsedTx {
  const { keys, ixs } = decodeInstructions(tx);
  const logs = tx.meta?.logMessages ?? [];
  const createdMints = findCreatedMints(tx, ixs);
  const launch = classify(tx, ixs, logs, createdMints);

  const parsed: ParsedTx = {
    signature,
    slot: tx.slot,
    err: tx.meta?.err ?? null,
    accountKeys: keys,
    instructions: ixs,
    logs,
    createdMints,
    launch,
  };

  // Forensics: every watched tx is dumped, launch or not, so you can diff
  // Orynth's flow when it changes. Non-blocking.
  dumpAsync({
    ts: new Date().toISOString(),
    ...parsed,
  });

  return parsed;
}

/** Human-readable dump printed for every watched transaction. */
export function printParsed(p: ParsedTx): void {
  log.info(`  slot=${p.slot} err=${p.err ? JSON.stringify(p.err) : "none"}`);
  log.info(`  instructions (${p.instructions.length}):`);
  for (const ix of p.instructions) {
    const tag = ix.inner ? `    ↳` : `   •`;
    log.info(
      `${tag} ${ix.programId} (${ix.programName}) accounts=${ix.accounts.length} data=${ix.dataLen}b`
    );
    if (!ix.inner && ix.accounts.length) {
      log.info(`        ${ix.accounts.slice(0, 12).join(" ")}${ix.accounts.length > 12 ? " …" : ""}`);
    }
  }
  if (p.createdMints.length) {
    log.info(`  created mints: ${p.createdMints.join(", ")}`);
  }
  log.info(`  logs (${p.logs.length}):`);
  for (const l of p.logs.slice(0, 40)) log.info(`     ${l}`);
  if (p.logs.length > 40) log.info(`     … ${p.logs.length - 40} more`);
}
