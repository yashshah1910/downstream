// Onchain verification: re-checks sampled edges against Solana itself with getTransaction.
// For an edge "wallet sold A (tx1) and bought B (tx2)" it confirms that the wallet signed both
// transactions, that its balance of A went down in tx1 and its balance of B went up in tx2, and that
// those balance changes match the token amounts CoinGecko reported for the two trades (within 2%).
// This confirms the trades; that the proceeds of tx1 paid for tx2 is the method's assumption (METHODS.md).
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

/**
 * Owners (other than `exclude`) whose balance of `mint` changed by `amount` (within tolerance) in the transaction,
 * in the given direction: -1 for a balance that fell (the seller's side), +1 for one that rose.
 */
export function ownersMoving(tx: any, mint: string, amount: number | null | undefined, exclude: string[], direction: 1 | -1): string[] {
  if (!amount) return [];
  const owners = new Set<string>();
  for (const b of [...(tx?.meta?.preTokenBalances ?? []), ...(tx?.meta?.postTokenBalances ?? [])]) if (b.mint === mint && b.owner && !exclude.includes(b.owner)) owners.add(b.owner);
  return [...owners].filter((o) => { const d = balanceDelta(tx, [o], mint); return Math.sign(d) === direction && amountMatches(d, amount); });
}

export function signedBy(tx: any, wallet: string): boolean {
  return signers(tx).includes(wallet);
}

export interface EdgeCheck { ok: boolean; detail: string; }

/** Bumped when the checks change, so cached results from older checks are redone. */
export const CHECK_VERSION = 4;
export const AMOUNT_TOLERANCE = 0.02;

/** Whether an onchain balance change matches a reported trade amount. Unknown (null) without a reported amount. */
export function amountMatches(onchain: number, reported: number | null | undefined): boolean | null {
  if (!reported || !(reported > 0)) return null;
  return Math.abs(Math.abs(onchain) - reported) <= AMOUNT_TOLERANCE * reported;
}

const fmtAmt = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(0) : v.toPrecision(4));

export async function verifyEdge(e: { wallet: string; src: string; dst: string; sellTx: string; buyTx: string; soldAmt?: number | null; boughtAmt?: number | null }): Promise<EdgeCheck> {
  const sell = await getTx(e.sellTx);
  const buy = e.buyTx === e.sellTx ? sell : await getTx(e.buyTx);
  if (!sell || !buy) return { ok: false, detail: "transaction not found" };
  if (sell.meta?.err || buy.meta?.err) return { ok: false, detail: "transaction failed onchain" };
  if (!signedBy(sell, e.wallet) || !signedBy(buy, e.wallet)) return { ok: false, detail: "wallet did not sign both transactions" };
  const sold = balanceDelta(sell, signers(sell), e.src);
  const bought = balanceDelta(buy, signers(buy), e.dst);
  // Smart-wallet and bot setups: the signer trades for a token account owned by a program account.
  const delegated = (tx: any, mint: string, amt: number | null | undefined, dir: 1 | -1) => {
    const o = ownersMoving(tx, mint, amt, signers(tx), dir);
    return o.length ? `; the reported amount moved in an account owned by ${o[0].slice(0, 6)}…, which the signer trades for but does not own` : "";
  };
  if (!(sold < 0)) return { ok: false, detail: `no decrease of the sold token in the signer's accounts${delegated(sell, e.src, e.soldAmt, -1)}` };
  if (!(bought > 0)) return { ok: false, detail: `no increase of the bought token in the signer's accounts${delegated(buy, e.dst, e.boughtAmt, 1)}` };
  if (buy.blockTime < sell.blockTime) return { ok: false, detail: "buy happened before the sale" };
  if (amountMatches(sold, e.soldAmt) === false) return { ok: false, detail: `sold ${fmtAmt(-sold)} onchain, reported ${fmtAmt(e.soldAmt!)}` };
  if (amountMatches(bought, e.boughtAmt) === false) return { ok: false, detail: `bought ${fmtAmt(bought)} onchain, reported ${fmtAmt(e.boughtAmt!)}` };
  const amounts = e.soldAmt && e.boughtAmt ? ", amounts match" : "";
  return { ok: true, detail: `signer, sale and purchase confirmed${amounts}` };
}

export async function verifyEvidence(db: Db, evidence: { wallet: string; src: string; dst: string; sellTx: string; buyTx: string }[], n = 50,
  log: (s: string) => void = () => {}): Promise<{ checked: number; ok: number; failures: { sellTx: string; buyTx: string; detail: string }[] }> {
  const get = db.prepare("SELECT ok, detail FROM verifications WHERE sell_tx=? AND buy_tx=? AND version=?");
  const put = db.prepare("INSERT OR REPLACE INTO verifications (sell_tx, buy_tx, wallet, ok, detail, checked_at, version) VALUES (?, ?, ?, ?, ?, ?, ?)");
  // Net units of a token the wallet gave up in a transaction, as CoinGecko reported its trades.
  const net = db.prepare(`SELECT COALESCE(SUM(CASE WHEN from_token=? THEN from_amt ELSE 0 END), 0)
      - COALESCE(SUM(CASE WHEN to_token=? THEN to_amt ELSE 0 END), 0) n FROM trades WHERE tx=? AND wallet=? AND anomalous=0`);
  const netOut = (tx: string, wallet: string, token: string) => Number((net.get(token, token, tx, wallet) as any)?.n ?? 0);
  let checked = 0, ok = 0;
  const failures: { sellTx: string; buyTx: string; detail: string }[] = [];
  for (const e of evidence.slice(0, n)) {
    let r = get.get(e.sellTx, e.buyTx, CHECK_VERSION) as any;
    if (!r) {
      try {
        const sold = netOut(e.sellTx, e.wallet, e.src), bought = -netOut(e.buyTx, e.wallet, e.dst);
        const c = await verifyEdge({ ...e, soldAmt: sold > 0 ? sold : null, boughtAmt: bought > 0 ? bought : null });
        put.run(e.sellTx, e.buyTx, e.wallet, c.ok ? 1 : 0, c.detail, Math.floor(Date.now() / 1000), CHECK_VERSION);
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
