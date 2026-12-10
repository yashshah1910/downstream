// Onchain verification: re-checks sampled edges against Solana itself with getTransaction.
// For an edge "wallet sold A (tx1) and bought B (tx2)" it confirms that the wallet signed both
// transactions, that its balance of A went down in tx1 and its balance of B went up in tx2.
import type { Db } from "./db.ts";
import { config } from "./config.ts";
import { RateLimiter, sleep } from "./http.ts";
import { SOL } from "./tokens.ts";

const rpcLimiter = new RateLimiter(Number(process.env.RPC_RPM || 120));

interface TokenBal { owner?: string; mint: string; uiTokenAmount: { uiAmount: number | null; amount: string } }

async function rpc(method: string, params: unknown[]): Promise<any> {
  for (let attempt = 0; attempt < 5; attempt++) {
    await rpcLimiter.take();
    const res = await fetch(config.rpcUrl, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(30_000) });
    if (res.status === 429 || res.status >= 500) { await sleep(2000 * 2 ** attempt); continue; }
    const j = await res.json();
    if (j.error) throw new Error(`${method}: ${j.error.message}`);
    return j.result;
  }
  throw new Error(`${method}: rate limited`);
}

const txCache = new Map<string, any>();
async function getTx(sig: string) {
  if (!txCache.has(sig)) txCache.set(sig, await rpc("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]));
  return txCache.get(sig);
}

/** All signers of a parsed transaction. The first is the fee payer, which is what CoinGecko reports as the trader. */
export function signers(tx: any): string[] {
  const keys: any[] = tx?.transaction?.message?.accountKeys ?? [];
  return keys.filter((k) => k.signer).map((k) => k.pubkey ?? k);
}

/**
 * Net change of `mint` held by any of `owners` in a parsed transaction (native SOL counts for wSOL).
 * Owners are the signer set: some setups pay fees from one key while a co-signer holds the tokens.
 */
export function balanceDelta(tx: any, owners: string[], mint: string): number {
  const own = new Set(owners);
  const sum = (arr: TokenBal[] | undefined) => (arr ?? []).filter((b) => b.owner && own.has(b.owner) && b.mint === mint)
    .reduce((a, b) => a + Number(b.uiTokenAmount.uiAmount ?? 0), 0);
  let d = sum(tx?.meta?.postTokenBalances) - sum(tx?.meta?.preTokenBalances);
  if (mint === SOL) {
    const keys: any[] = tx?.transaction?.message?.accountKeys ?? [];
    keys.forEach((k, i) => { if (own.has(k.pubkey ?? k)) d += ((tx.meta.postBalances[i] ?? 0) - (tx.meta.preBalances[i] ?? 0)) / 1e9; });
  }
  return d;
}

export function signedBy(tx: any, wallet: string): boolean {
  return signers(tx).includes(wallet);
}

export interface EdgeCheck { ok: boolean; detail: string; }

export async function verifyEdge(e: { wallet: string; src: string; dst: string; sellTx: string; buyTx: string }): Promise<EdgeCheck> {
  const sell = await getTx(e.sellTx);
  const buy = e.buyTx === e.sellTx ? sell : await getTx(e.buyTx);
  if (!sell || !buy) return { ok: false, detail: "transaction not found" };
  if (sell.meta?.err || buy.meta?.err) return { ok: false, detail: "transaction failed onchain" };
  if (!signedBy(sell, e.wallet) || !signedBy(buy, e.wallet)) return { ok: false, detail: "wallet did not sign both transactions" };
  const sold = balanceDelta(sell, signers(sell), e.src);
  const bought = balanceDelta(buy, signers(buy), e.dst);
  if (!(sold < 0)) return { ok: false, detail: `no decrease of the sold token (${sold})` };
  if (!(bought > 0)) return { ok: false, detail: `no increase of the bought token (${bought})` };
  if (buy.blockTime < sell.blockTime) return { ok: false, detail: "buy happened before the sale" };
  return { ok: true, detail: "signer, sale and purchase confirmed" };
}

export async function verifyEvidence(db: Db, evidence: { wallet: string; src: string; dst: string; sellTx: string; buyTx: string }[], n = 50,
  log: (s: string) => void = () => {}): Promise<{ checked: number; ok: number; failures: { sellTx: string; buyTx: string; detail: string }[] }> {
  const get = db.prepare("SELECT ok, detail FROM verifications WHERE sell_tx=? AND buy_tx=?");
  const put = db.prepare("INSERT OR REPLACE INTO verifications (sell_tx, buy_tx, wallet, ok, detail, checked_at) VALUES (?, ?, ?, ?, ?, ?)");
  let checked = 0, ok = 0;
  const failures: { sellTx: string; buyTx: string; detail: string }[] = [];
  for (const e of evidence.slice(0, n)) {
    let r = get.get(e.sellTx, e.buyTx) as any;
    if (!r) {
      try {
        const c = await verifyEdge(e);
        put.run(e.sellTx, e.buyTx, e.wallet, c.ok ? 1 : 0, c.detail, Math.floor(Date.now() / 1000));
        r = { ok: c.ok ? 1 : 0, detail: c.detail };
      } catch (err) {
        log(`verify ${e.sellTx.slice(0, 8)}: ${(err as Error).message.slice(0, 100)}`);
        continue; // RPC trouble is not a verification failure
      }
    }
    checked++;
    if (r.ok) ok++; else failures.push({ sellTx: e.sellTx, buyTx: e.buyTx, detail: r.detail });
  }
  return { checked, ok, failures };
}
