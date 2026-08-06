import type { Logs, VersionedTransactionResponse } from "@solana/web3.js";
import { CONFIG } from "./config.js";
import { connection, wsConnection } from "./wallet.js";
import { BoundedSet, log, retry, sleep } from "./utils.js";
import { parseTransaction, printParsed } from "./parser.js";
import { buy, alreadyBought } from "./buyer.js";

/** Signatures already handled. The WS replays on reconnect; this stops re-parsing. */
const seenSignatures = new BoundedSet(10_000);

let subscriptionId: number | null = null;
let healthTimer: NodeJS.Timeout | null = null;
let stopped = false;
let lastEventAt = Date.now();

/* ------------------------------------------------------------------ */
/* subscription                                                        */
/* ------------------------------------------------------------------ */

/**
 * Subscribe to logs mentioning ONLY the watched wallet.
 *
 * `onLogs` with a pubkey filter is the cheapest possible subscription on the
 * free Helius tier: one filter, one socket, no polling. Commitment is
 * `processed` — logs arrive as soon as the leader has executed the tx, typically
 * hundreds of ms before `confirmed`.
 */
async function subscribe(): Promise<void> {
  subscriptionId = wsConnection.onLogs(
    CONFIG.WATCHED_WALLET,
    (logsResult, ctx) => {
      lastEventAt = Date.now();
      // Do NOT await here — returning immediately keeps the socket handler
      // unblocked so a burst of events is processed in parallel.
      void handleLogs(logsResult, ctx.slot);
    },
    "processed"
  );
  log.ok(
    `Subscribed to logs for ${CONFIG.WATCHED_WALLET_STR} (subscription #${subscriptionId})`
  );
}

async function unsubscribe(): Promise<void> {
  if (subscriptionId === null) return;
  const id = subscriptionId;
  subscriptionId = null;
  try {
    await wsConnection.removeOnLogsListener(id);
  } catch {
    /* socket may already be gone */
  }
}

/* ------------------------------------------------------------------ */
/* event handling                                                      */
/* ------------------------------------------------------------------ */

async function handleLogs(logsResult: Logs, slot: number): Promise<void> {
  const signature = logsResult.signature;
  if (!signature) return;
  if (!seenSignatures.add(signature)) return; // already handled

  if (logsResult.err) {
    // Failed transactions cannot have launched anything.
    return;
  }

  const detectedAt = Date.now();
  log.hot(`Transaction detected — ${signature} (slot ${slot})`);
  log.info("Parsing...");

  let tx: VersionedTransactionResponse | null = null;
  try {
    tx = await fetchTransaction(signature);
  } catch (e) {
    log.err(
      `Could not fetch ${signature}: ${e instanceof Error ? e.message : String(e)}`
    );
    return;
  }
  if (!tx) return;

  const parsed = parseTransaction(signature, tx);
  printParsed(parsed);

  const { launch } = parsed;

  if (!launch.isLaunch) {
    log.info(
      `Not a launch (score ${launch.score.toFixed(2)}): ${launch.reasons.join("; ") || "no launch signals"}`
    );
    return;
  }

  log.ok(`Launch detected  (score ${launch.score.toFixed(2)})`);
  log.ok(`  Mint:    ${launch.mint}`);
  log.ok(`  Pool:    ${launch.pool ?? "unknown (Jupiter will route)"}`);
  log.ok(`  Program: ${launch.program} (${launch.programName})`);
  log.info(`  Signals: ${launch.reasons.join("; ")}`);
  log.info(`  Detection→decision latency: ${Date.now() - detectedAt}ms`);

  if (!launch.mint) return;
  if (alreadyBought(launch.mint)) {
    log.warn(`Already handled mint ${launch.mint} — skipping`);
    return;
  }

  await buy(launch.mint, {
    pool: launch.pool,
    program: launch.program,
    programName: launch.programName,
  });
}

/**
 * Fetch the full transaction.
 *
 * At `processed` the tx is frequently not yet queryable the instant its logs
 * arrive, so we retry tightly. `maxSupportedTransactionVersion: 0` is required
 * or any ALT-using launch tx comes back as an error.
 */
async function fetchTransaction(
  signature: string
): Promise<VersionedTransactionResponse | null> {
  return retry(
    async () => {
      const tx = await connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      if (!tx) throw new Error("not yet available");
      return tx;
    },
    {
      attempts: CONFIG.TX_FETCH_MAX_ATTEMPTS,
      delayMs: CONFIG.TX_FETCH_RETRY_DELAY_MS,
      label: `getTransaction(${signature.slice(0, 8)}…)`,
    }
  );
}

/* ------------------------------------------------------------------ */
/* liveness + reconnect                                                */
/* ------------------------------------------------------------------ */

/**
 * web3.js reconnects its socket internally, but a silently-dead subscription is
 * a real failure mode on free endpoints: the socket looks open while the server
 * has forgotten the filter. We re-establish the subscription if the socket drops
 * and, as a backstop, re-subscribe after a long silence.
 *
 * This is not polling for transactions — it is a heartbeat on the subscription
 * itself. Detection remains 100% push-driven.
 */
function startHealthLoop(): void {
  const IDLE_RESUBSCRIBE_MS = 10 * 60 * 1000;

  healthTimer = setInterval(async () => {
    if (stopped) return;
    const idle = Date.now() - lastEventAt;

    try {
      // Cheap liveness probe over the same HTTP connection.
      await connection.getSlot("processed");
    } catch (e) {
      log.warn(
        `RPC health check failed: ${e instanceof Error ? e.message : String(e)}`
      );
    }

    if (idle > IDLE_RESUBSCRIBE_MS) {
      log.warn(
        `No websocket events for ${Math.round(idle / 1000)}s — re-subscribing to be safe.`
      );
      lastEventAt = Date.now();
      await unsubscribe();
      await subscribeWithRetry();
    }
  }, 30_000);

  healthTimer.unref?.();
}

async function subscribeWithRetry(): Promise<void> {
  let delay = 500;
  while (!stopped) {
    try {
      await subscribe();
      return;
    } catch (e) {
      log.err(
        `Subscribe failed: ${e instanceof Error ? e.message : String(e)} — retrying in ${delay}ms`
      );
      await sleep(delay);
      delay = Math.min(delay * 2, 10_000);
    }
  }
}

/**
 * Hook the underlying rpc-websockets client so a real disconnect is logged and
 * the subscription is rebuilt. web3.js exposes this only as a private field, so
 * we access it defensively.
 */
function attachSocketHandlers(): void {
  const client = (wsConnection as unknown as { _rpcWebSocket?: any })._rpcWebSocket;
  if (!client || typeof client.on !== "function") {
    log.warn("Could not attach socket handlers (web3.js internals changed) — relying on health loop.");
    return;
  }

  client.on("open", () => {
    log.ok("WebSocket connected");
    lastEventAt = Date.now();
  });

  client.on("close", () => {
    if (stopped) return;
    log.warn("WebSocket closed — web3.js will reconnect; subscription will be restored.");
    subscriptionId = null;
    // Give web3.js a moment to reopen, then re-arm our subscription.
    setTimeout(() => {
      if (!stopped && subscriptionId === null) void subscribeWithRetry();
    }, 1_000);
  });

  client.on("error", (e: unknown) => {
    log.warn(`WebSocket error: ${e instanceof Error ? e.message : String(e)}`);
  });
}

/* ------------------------------------------------------------------ */
/* lifecycle                                                           */
/* ------------------------------------------------------------------ */

export async function startWatching(): Promise<void> {
  stopped = false;
  attachSocketHandlers();
  await subscribeWithRetry();
  startHealthLoop();
  log.info("Watching wallet...");
}

export async function stopWatching(): Promise<void> {
  stopped = true;
  if (healthTimer) clearInterval(healthTimer);
  await unsubscribe();
}
