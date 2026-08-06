import { CONFIG } from "/Users/apple/Documents/Works/Blockchain/snipebot/src/config.js";
import { connection, WALLET } from "/Users/apple/Documents/Works/Blockchain/snipebot/src/wallet.js";
import { VersionedTransaction, TransactionMessage, ComputeBudgetProgram } from "@solana/web3.js";

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const WSOL = "So11111111111111111111111111111111111111112";

const qurl = `${CONFIG.JUPITER_API}/quote?inputMint=${WSOL}&outputMint=${BONK}&amount=250000000&slippageBps=1500&onlyDirectRoutes=true&asLegacyTransaction=false`;
const q: any = await fetch(qurl).then(r => r.json());
console.log("QUOTE out:", q.outAmount, "via", q.routePlan?.[0]?.swapInfo?.label);

const sw: any = await fetch(`${CONFIG.JUPITER_API}/swap`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ quoteResponse: q, userPublicKey: WALLET.publicKey.toBase58(), wrapAndUnwrapSol: true, dynamicComputeUnitLimit: false, prioritizationFeeLamports: 0, asLegacyTransaction: false })
}).then(r => r.json());
if (!sw.swapTransaction) { console.log("SWAP ERR", JSON.stringify(sw).slice(0,300)); process.exit(1); }

let tx = VersionedTransaction.deserialize(Buffer.from(sw.swapTransaction, "base64"));
console.log("Jupiter tx: ALTs =", tx.message.addressTableLookups.length, "size =", tx.serialize().length);

// replicate applyComputeBudget
const keys = tx.message.addressTableLookups.map(l => l.accountKey);
const tables = (await Promise.all(keys.map(k => connection.getAddressLookupTable(k).then(r => r.value)))).filter(Boolean) as any[];
const dec = TransactionMessage.decompile(tx.message, { addressLookupTableAccounts: tables });
const cb = ComputeBudgetProgram.programId.toBase58();
dec.instructions = [
  ComputeBudgetProgram.setComputeUnitLimit({ units: CONFIG.COMPUTE_UNIT_LIMIT }),
  ComputeBudgetProgram.setComputeUnitPrice({ microLamports: CONFIG.PRIORITY_FEE_MICROLAMPORTS }),
  ...dec.instructions.filter(i => i.programId.toBase58() !== cb),
];
const rebuilt = new VersionedTransaction(dec.compileToV0Message(tables));
rebuilt.sign([WALLET]);
const raw = rebuilt.serialize();
console.log("Rebuilt+signed OK: size =", raw.length, "(limit 1232), ALTs kept =", rebuilt.message.addressTableLookups.length);

const sim = await connection.simulateTransaction(rebuilt, { replaceRecentBlockhash: true, sigVerify: false });
console.log("SIM err:", JSON.stringify(sim.value.err));
console.log("SIM units:", sim.value.unitsConsumed);
console.log("SIM logs tail:", (sim.value.logs||[]).slice(-4).join(" | "));
