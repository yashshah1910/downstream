// Onchain verification: re-checks sampled edges against Solana itself with getTransaction.
// For an edge "wallet sold A (tx1) and bought B (tx2)" it confirms that the wallet signed both
// transactions, that its balance of A went down in tx1 and its balance of B went up in tx2, and that
// those balance changes match the token amounts CoinGecko reported for the two trades (within 2%).
// This confirms the trades; that the proceeds of tx1 paid for tx2 is the method's assumption (METHODS.md).
import type { Db } from "./db.ts";
import { config } from "./config.ts";
import { RateLimiter, sleep } from "./http.ts";
import { QUOTE, SOL } from "./tokens.ts";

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

/** Balance of `mint` (native SOL counts for wSOL) held by `owners` just before the transaction ran. */
export function balanceBefore(tx: any, owners: string[], mint: string): number {
  const own = new Set(owners);
  let b = (tx?.meta?.preTokenBalances ?? []).filter((x: TokenBal) => x.owner && own.has(x.owner) && x.mint === mint)
    .reduce((a: number, x: TokenBal) => a + Number(x.uiTokenAmount.uiAmount ?? 0), 0);
  if (mint === SOL) {
    const keys: any[] = tx?.transaction?.message?.accountKeys ?? [];
    keys.forEach((k, i) => { if (own.has(k.pubkey ?? k)) b += (tx.meta.preBalances[i] ?? 0) / 1e9; });
  }
  return b;
}

/** Rent for a new token account, paid in SOL when a buy opens one. */
const SOL_ACCOUNT_RENT = 0.00204;

/** Money moves smaller than about a dollar (tips, dust) are not spend or proceeds. */
const MIN_MONEY: (mint: string) => number = (mint) => (mint === SOL ? 0.005 : 1);

/** Money tokens (SOL or a stablecoin) whose balance on `wallet` moved in `dir` by more than dust in the transaction. */
export function moneyMoves(tx: any, wallet: string, dir: 1 | -1, adjust: (mint: string, d: number) => number = (_m, d) => d): Map<string, number> {
  const out = new Map<string, number>();
  for (const mint of Object.keys(QUOTE)) {
    const d = adjust(mint, balanceDelta(tx, [wallet], mint)) * dir;
    if (d > MIN_MONEY(mint)) out.set(mint, d);
  }
  return out;
}

/**
 * The counterfactual: without this sale, could the wallet have paid for the buy? The money is read onchain, not
 * from the reported trades, so routed buys (money → token → bought token in one transaction) are tested too.
 * The buy must spend exactly one money token, and the sale must have brought in that same token: a sale into USDC
 * and a buy paid in SOL say nothing about each other (any conversion between them is not traced), so they are
 * not tested. Without the sale the wallet would have held, just before the buy, its actual balance less the part
 * of the sale's money still in it. If the buy spent more than that, the sale's money paid for at least part of it
 * ("needed"); otherwise the wallet could have paid from money it held anyway ("had"). How much of the sale's money
 * was still there is not observed: `left` is the FIFO share of the proceeds not yet spent on earlier buys. So the
 * test is run twice: subtracting that share (`unspent`, the primary reading: earlier buys paid from these proceeds
 * would not have happened either) and subtracting all the proceeds (`all`, as if those earlier buys had been paid
 * from other money). The second can only say "needed" more often; the two bound the answer. Balances are the trader's own key only,
 * so a co-signing relayer's SOL does not count; the network fee, and rent only when the buy opened a token account,
 * are not purchase spend.
 */
export type Funding = "needed" | "had";
/** The onchain amounts the funding test needs, in the money token the buy spent. Kept raw so the verdict can be redone without the RPC. */
export interface FundingRaw { spent: number; before: number; proceeds: number }
export function fundingVerdicts(f: FundingRaw, left = 1): { unspent: Funding; all: Funding } {
  const l = Math.min(1, Math.max(0, left));
  const verdict = (gone: number): Funding => (f.spent > f.before - gone ? "needed" : "had");
  return { unspent: verdict(f.proceeds * l), all: verdict(f.proceeds) };
}
export function fundingOf(sell: any, buy: any, e: { wallet: string; dst: string; sameTx: boolean; left?: number }): { unspent: Funding; all: Funding } | null {
  const raw = fundingRawOf(sell, buy, e);
  return raw ? fundingVerdicts(raw, e.left) : null;
}
export function fundingRawOf(sell: any, buy: any, e: { wallet: string; dst: string; sameTx: boolean }): FundingRaw | null {
  if (e.sameTx) return null;
  const hadAccount = (buy.meta?.preTokenBalances ?? []).some((b: TokenBal) => b.owner === e.wallet && b.mint === e.dst);
  const overhead = (buy.meta?.fee ?? 0) / 1e9 + (hadAccount ? 0 : SOL_ACCOUNT_RENT);
  const spentBy = moneyMoves(buy, e.wallet, -1, (m, d) => (m === SOL ? d + overhead : d));
  if (spentBy.size !== 1) return null;
  const [pay, spent] = [...spentBy][0];
  const proceeds = moneyMoves(sell, e.wallet, 1).get(pay);
  if (proceeds === undefined) return null;
  return { spent, before: balanceBefore(buy, [e.wallet], pay), proceeds };
}

export function signedBy(tx: any, wallet: string): boolean {
  return signers(tx).includes(wallet);
}

export interface EdgeCheck { ok: boolean; detail: string; funding?: FundingRaw | null; }

/** Bumped when the checks change, so cached results from older checks are redone. */
export const CHECK_VERSION = 9;
export const AMOUNT_TOLERANCE = 0.02;

/** Whether an onchain balance change matches a reported trade amount. Unknown (null) without a reported amount. */
export function amountMatches(onchain: number, reported: number | null | undefined): boolean | null {
  if (!reported || !(reported > 0)) return null;
  return Math.abs(Math.abs(onchain) - reported) <= AMOUNT_TOLERANCE * reported;
}

const fmtAmt = (v: number) => (Math.abs(v) >= 1000 ? v.toFixed(0) : v.toPrecision(4));

export async function verifyEdge(e: { wallet: string; src: string; dst: string; sellTx: string; buyTx: string; soldAmt?: number | null; boughtAmt?: number | null; lotLeft?: number }): Promise<EdgeCheck> {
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
  return { ok: true, detail: `signer, sale and purchase confirmed${amounts}`, funding: fundingRawOf(sell, buy, { wallet: e.wallet, dst: e.dst, sameTx: e.buyTx === e.sellTx }) };
}

export async function verifyEvidence(db: Db, evidence: { wallet: string; src: string; dst: string; sellTx: string; buyTx: string; lotLeft?: number }[], n = 50,
  log: (s: string) => void = () => {}): Promise<{ checked: number; ok: number; failures: { sellTx: string; buyTx: string; detail: string }[]; funding: { needed: number; had: number; unknown: number; neededAll: number } }> {
  // The funding amounts are cached raw (JSON in `funding`); the verdict uses this build's unspent share.
  const get = db.prepare("SELECT ok, detail, funding FROM verifications WHERE sell_tx=? AND buy_tx=? AND version=?");
  const put = db.prepare("INSERT OR REPLACE INTO verifications (sell_tx, buy_tx, wallet, ok, detail, checked_at, version, funding) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
  // Net units of a token the wallet gave up in a transaction, as CoinGecko reported its trades.
  const net = db.prepare(`SELECT COALESCE(SUM(CASE WHEN from_token=? THEN from_amt ELSE 0 END), 0)
      - COALESCE(SUM(CASE WHEN to_token=? THEN to_amt ELSE 0 END), 0) n FROM trades WHERE tx=? AND wallet=? AND anomalous=0`);
  const netOut = (tx: string, wallet: string, token: string) => Number((net.get(token, token, tx, wallet) as any)?.n ?? 0);
  let checked = 0, ok = 0;
  const funding = { needed: 0, had: 0, unknown: 0, neededAll: 0 };
  const failures: { sellTx: string; buyTx: string; detail: string }[] = [];
  for (const e of evidence.slice(0, n)) {
    let r = get.get(e.sellTx, e.buyTx, CHECK_VERSION) as any;
    if (!r) {
      try {
        const sold = netOut(e.sellTx, e.wallet, e.src), bought = -netOut(e.buyTx, e.wallet, e.dst);
        const c = await verifyEdge({ ...e, soldAmt: sold > 0 ? sold : null, boughtAmt: bought > 0 ? bought : null });
        const raw = c.funding ? JSON.stringify(c.funding) : null;
        put.run(e.sellTx, e.buyTx, e.wallet, c.ok ? 1 : 0, c.detail, Math.floor(Date.now() / 1000), CHECK_VERSION, raw);
        r = { ok: c.ok ? 1 : 0, detail: c.detail, funding: raw };
      } catch (err) {
        log(`verify ${e.sellTx.slice(0, 8)}: ${(err as Error).message.slice(0, 100)}`);
        continue; // RPC trouble is not a verification failure
      }
    }
    checked++;
    if (r.ok) {
      ok++;
      const v = r.funding ? fundingVerdicts(JSON.parse(r.funding) as FundingRaw, e.lotLeft ?? 1) : null;
      if (v?.unspent === "needed") funding.needed++; else if (v?.unspent === "had") funding.had++; else funding.unknown++;
      if (v?.all === "needed") funding.neededAll++;
    }
    else failures.push({ sellTx: e.sellTx, buyTx: e.buyTx, detail: r.detail });
  }
  return { checked, ok, failures, funding };
}
