import { CONFIG } from "./config.js";
import { preflightWallet, connection } from "./wallet.js";
import { startWatching, stopWatching } from "./watcher.js"; 
import { log } from "./utils.js"; 

const BANNER = `
┌──────────────────────────────────────────────┐
│  Orynth wallet launch sniper                 │
└──────────────────────────────────────────────┘`;

async function main(): Promise<void> {
  console.log(BANNER); 

  log.info(`Watched wallet:  ${CONFIG.WATCHED_WALLET_STR}`);   
  log.info(`Buy amount:      ${CONFIG.BUY_AMOUNT_SOL} SOL`);
  log.info(`Slippage:        ${CONFIG.SLIPPAGE_BPS} bps (${CONFIG.SLIPPAGE_BPS / 100}%)`);
  log.info(`Priority fee:    ${CONFIG.PRIORITY_FEE_MICROLAMPORTS} µlamports/CU`);
  log.info(`Compute limit:   ${CONFIG.COMPUTE_UNIT_LIMIT} CU`); 
  log.info(`Dump file:       ${CONFIG.LAUNCH_DUMP_FILE}`); 
  if (CONFIG.DRY_RUN) log.warn("DRY_RUN is enabled — no transactions will be sent.");

  // Warm the HTTP connection (TLS handshake + DNS) before anything can fire.
  const t = Date.now();
  const slot = await connection.getSlot("processed");
  log.ok(`HTTP RPC connected — slot ${slot} (${Date.now() - t}ms)`);

  await preflightWallet();
  await startWatching();
}

/* ------------------------------------------------------------------ */
/* graceful shutdown                                                   */
/* ------------------------------------------------------------------ */

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.warn(`\nReceived ${signal} — shutting down...`);
  try {
    await stopWatching();
  } catch {
    /* best effort */
  }
  log.ok("Stopped cleanly.");
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

// A rejected promise in a detached buy path must never kill the watcher.
process.on("unhandledRejection", (r) => {
  log.err("Unhandled rejection:", r instanceof Error ? r.message : r);
});
process.on("uncaughtException", (e) => {
  log.err("Uncaught exception:", e?.message ?? e);
});

main().catch((e) => {
  log.err("Fatal:", e instanceof Error ? e.message : e);
  process.exit(1);
});
