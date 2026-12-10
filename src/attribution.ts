// FIFO proceeds tagging: links a wallet's sell of token A to what it buys next with that money.
//
// For one wallet, trades are walked in time order:
//   - selling token A for money (SOL or a USD stablecoin) opens a "lot": $X of A-proceeds at time t;
//   - buying token B with money consumes open lots, oldest first (FIFO), newest first (LIFO) or proportionally,
//     creating edges A -> B with a USD amount and a lag;
//   - a direct A -> B swap is an edge on its own (lag 0);
//   - money -> money swaps (SOL <-> USDC) change nothing: proceeds stay tagged;
//   - a lot still open `windowSec` after it was created is closed as "not redeployed".
// Multi-leg transactions are first netted (see netTransactions), so routing hops never look like decisions.
// Proceeds-first is an assumption: the wallet may also hold older SOL. See docs/METHODS.md.

export interface Swap {
  id: string;
  ts: number; // unix seconds
  tx: string;
  pool?: string;
  dex?: string | null;
  from: string; // token sent
  to: string; // token received
  usd: number;
  fromAmt?: number | null;
  toAmt?: number | null;
  anomalous?: boolean;
}

export interface Lot {
  token: string;
  usd: number; // proceeds of the exit
  ts: number;
  tx: string;
  dex: string | null;
  remaining: number;
  firstUseLag: number | null; // seconds from exit to the first redeployment out of this lot
  direct: boolean;
  idx: number;
  transit?: Map<string, number>; // proceeds currently parked in a transit asset (token -> usd)
  /** Proceeds parked in a pass-through asset at the sale, and when parts of them were released. */
  parkedUsd?: number;
  releases?: { ts: number; usd: number }[];
}

/**
 * Proceeds of a lot still parked in a pass-through asset `horizonSec` after the sale: "in transit" at that
 * horizon. Past the window they are holds (edges), so this is zero from the window on.
 */
export function inTransitAt(lot: Lot, horizonSec: number, windowSec: number): number {
  if (!lot.parkedUsd || horizonSec >= windowSec) return 0;
  const out = (lot.releases ?? []).filter((r) => r.ts - lot.ts <= horizonSec).reduce((a, r) => a + r.usd, 0);
  return Math.max(0, lot.parkedUsd - out);
}

export interface Edge {
  src: string;
  dst: string;
  usd: number;
  lag: number; // seconds
  sellTs: number;
  sellTx: string;
  buyTx: string;
  srcDex: string | null;
  dstDex: string | null;
  direct: boolean;
  lot: number; // index into AttributionResult.lots
  /** Proceeds that stayed in a pass-through asset (a pool's WBTC or stock quote) to the end of the window. */
  held?: boolean;
}

/**
 * Which open proceeds a buy spends: oldest first (FIFO, the headline), newest first (LIFO) or all open
 * proceeds in proportion (pro-rata). FIFO and LIFO bracket how much of a day's exits a later buy is credited to.
 */
export type Method = "fifo" | "lifo" | "prorata";

export interface AttributionOptions {
  isMoney: (token: string) => boolean;
  /**
   * Parking assets (majors, LSTs) that proceeds may pass through: selling a memecoin into its WBTC-quoted
   * pool and then selling the WBTC keeps the memecoin's tag. Held to the end, the amount counts as into M.
   */
  isTransit?: (token: string) => boolean;
  windowSec?: number;
  method?: Method;
  /**
   * Trades are known up to here (unix s). Proceeds still parked in a pass-through asset when observation
   * ends before their window closes are undecided: they become neither a hold nor a purchase yet.
   */
  observedUntil?: number;
}

export interface AttributionResult {
  lots: Lot[];
  edges: Edge[];
  skippedArbTxs: number;
  freshBuysUsd: number; // buys not covered by any open lot (money that was already in the wallet)
}

const DAY = 86_400;
const EPS = 1e-9;

/** Share of a token's gross USD flow in one transaction below which its net flow counts as zero (routing hop). */
const HOP_TOLERANCE = 0.1;
/**
 * The same test on exact token amounts, used whenever every leg carries them. Each pool prices a token on
 * its own, so USD values of the two legs of a hop can differ by more than 10%; token amounts cannot.
 */
const HOP_TOLERANCE_AMT = 0.02;
/** A route gap needs unexplained money spent worth at least this share of the pass-through asset received. */
const GAP_MIN_SHARE = 0.75;
/** …and money coming in worth at least this share: a stray $3 SOL leg beside a cbBTC buy is no gap. */
const GAP_MIN_IN_SHARE = 0.5;

/**
 * Collapses each transaction to what the wallet actually gave up and got. A routed swap
 * A -> PUMP -> SOL becomes "sold A"; SOL -> X -> SOL (arbitrage) becomes nothing; A -> X -> B becomes a direct A -> B.
 * Single-leg transactions pass through untouched.
 */
export function netTransactions(swaps: Swap[], isMoney: (t: string) => boolean, isTransit: (t: string) => boolean = () => false): { legs: Swap[]; arbTxs: number; gapTxs: number } {
  const byTx = new Map<string, Swap[]>();
  for (const s of swaps) {
    if (s.anomalous || !(s.usd > 0)) continue;
    const arr = byTx.get(s.tx) ?? [];
    arr.push(s);
    byTx.set(s.tx, arr);
  }
  const legs: Swap[] = [];
  let arbTxs = 0, gapTxs = 0;
  for (const [tx, group] of byTx) {
    if (group.length === 1) { legs.push(group[0]); continue; }
    const flow = new Map<string, { inUsd: number; outUsd: number; inAmt: number; outAmt: number; amts: boolean; dex: string | null }>();
    const f = (t: string) => { let x = flow.get(t); if (!x) { x = { inUsd: 0, outUsd: 0, inAmt: 0, outAmt: 0, amts: true, dex: null }; flow.set(t, x); } return x; };
    for (const s of group) {
      const o = f(s.from); o.outUsd += s.usd; o.outAmt += s.fromAmt ?? 0; o.amts &&= (s.fromAmt ?? 0) > 0; o.dex ??= s.dex ?? null;
      const i = f(s.to); i.inUsd += s.usd; i.inAmt += s.toAmt ?? 0; i.amts &&= (s.toAmt ?? 0) > 0; i.dex ??= s.dex ?? null;
    }
    const sent: { t: string; usd: number; amt: number; dex: string | null }[] = [];
    const got: { t: string; usd: number; amt: number; dex: string | null }[] = [];
    let hops = 0;
    for (const [t, x] of flow) {
      const both = x.inUsd > 0 && x.outUsd > 0;
      let net: number;
      if (both && x.amts) {
        // Net on token amounts, valued at the transaction's average price for this token.
        const netAmt = x.inAmt - x.outAmt;
        if (Math.abs(netAmt) <= HOP_TOLERANCE_AMT * Math.max(x.inAmt, x.outAmt)) { if (!isMoney(t)) hops++; continue; }
        net = netAmt * ((x.inUsd + x.outUsd) / (x.inAmt + x.outAmt));
      } else {
        net = x.inUsd - x.outUsd;
        if (both && Math.abs(net) <= HOP_TOLERANCE * Math.max(x.inUsd, x.outUsd)) { if (!isMoney(t)) hops++; continue; }
      }
      if (isMoney(t)) continue;
      if (net < 0) sent.push({ t, usd: -net, amt: Math.max(0, x.outAmt - x.inAmt), dex: x.dex });
      else got.push({ t, usd: net, amt: Math.max(0, x.inAmt - x.outAmt), dex: x.dex });
    }
    // A route with a gap: the wallet ends up "holding" a pass-through asset (cbBTC) while the same transaction
    // also delivers money (…→ SOL). The leg in between went through a pool CoinGecko does not index, so the
    // pass-through asset was sold on, not kept: treat it as money.
    if (got.length && got.every((g) => isTransit(g.t))) {
      // The tell is money spent that the transaction never received (USDC out, no USDC in), with another
      // money token coming in, for most of the pass-through asset's value. A purchase paid with the wallet's
      // own SOL, or a sale split between SOL and cbBTC, spends money it also received, or none at all.
      let unexplained = 0, moneyIn = 0;
      for (const [t, x] of flow) if (isMoney(t)) {
        if (x.outUsd > 0 && x.inUsd === 0) unexplained += x.outUsd;
        else if (x.inUsd > x.outUsd) moneyIn += x.inUsd - x.outUsd;
      }
      const gotUsd0 = got.reduce((a, g) => a + g.usd, 0);
      if (unexplained >= GAP_MIN_SHARE * gotUsd0 && moneyIn >= GAP_MIN_IN_SHARE * gotUsd0) { got.length = 0; gapTxs++; }
    }
    if (!sent.length && !got.length) { if (hops) arbTxs++; continue; }
    const first = group.reduce((a, b) => (a.id < b.id ? a : b));
    const base = { ts: first.ts, tx, pool: first.pool };
    const sentUsd = sent.reduce((a, x) => a + x.usd, 0);
    const gotUsd = got.reduce((a, x) => a + x.usd, 0);
    const matched = Math.min(sentUsd, gotUsd);
    let k = 0;
    // token -> token part: proportional pairing of what was sent with what was received
    if (matched > 0) for (const a of sent) for (const b of got) {
      const usd = (matched * a.usd * b.usd) / (sentUsd * gotUsd);
      legs.push({ ...base, id: `${tx}#${k++}`, dex: b.dex, from: a.t, to: b.t, usd, fromAmt: (a.amt * usd) / a.usd, toAmt: (b.amt * usd) / b.usd });
    }
    // what is left on either side went to / came from money (ignore slippage-sized remainders)
    if (sentUsd - matched > HOP_TOLERANCE * sentUsd) for (const a of sent) {
      const usd = ((sentUsd - matched) * a.usd) / sentUsd;
      legs.push({ ...base, id: `${tx}#${k++}`, dex: a.dex, from: a.t, to: MONEY, usd, fromAmt: (a.amt * usd) / a.usd });
    }
    if (gotUsd - matched > HOP_TOLERANCE * gotUsd) for (const b of got) {
      const usd = ((gotUsd - matched) * b.usd) / gotUsd;
      legs.push({ ...base, id: `${tx}#${k++}`, dex: b.dex, from: MONEY, to: b.t, usd, toAmt: (b.amt * usd) / b.usd });
    }
  }
  return { legs, arbTxs, gapTxs };
}

/** Placeholder for "some quote asset" in netted legs. */
export const MONEY = "<money>";

/** Order: time, then within the same second exits before buys. */
export function orderSwaps(swaps: Swap[], isMoney: (t: string) => boolean): Swap[] {
  const rank = (s: Swap) => (!isMoney(s.from) ? 0 : 1);
  return [...swaps].sort((a, b) => a.ts - b.ts || rank(a) - rank(b) || a.id.localeCompare(b.id));
}

/** A hold is only known once the window has closed, so it carries the full window as its lag. */
const heldEdge = (lot: Lot, token: string, amt: number, windowSec: number): Edge => {
  if (lot.firstUseLag === null) lot.firstUseLag = windowSec;
  return { src: lot.token, dst: token, usd: amt, lag: windowSec, sellTs: lot.ts, sellTx: lot.tx, buyTx: lot.tx, srcDex: lot.dex, dstDex: lot.dex, direct: true, lot: lot.idx, held: true };
};

export function attribute(swaps: Swap[], opts: AttributionOptions): AttributionResult {
  const isMoney = (t: string) => t === MONEY || opts.isMoney(t);
  const isTransit = opts.isTransit ?? (() => false);
  // Parked proceeds per transit token, oldest first.
  const parked = new Map<string, Lot[]>();
  const park = (lot: Lot, token: string, usd: number) => {
    lot.parkedUsd = (lot.parkedUsd ?? 0) + usd;
    lot.transit ??= new Map();
    lot.transit.set(token, (lot.transit.get(token) ?? 0) + usd);
    const q = parked.get(token) ?? [];
    if (!q.includes(lot)) q.push(lot);
    parked.set(token, q);
  };
  /** Release up to `usd` of proceeds parked in `token`, oldest lots first. */
  const unpark = (token: string, usd: number, now: number, onto: (lot: Lot, amt: number) => void): number => {
    const q = parked.get(token);
    let left = usd;
    while (q?.length && left > EPS) {
      const lot = q[0];
      const have = lot.transit?.get(token) ?? 0;
      const amt = Math.min(have, left);
      if (amt > EPS) { (lot.releases ??= []).push({ ts: now, usd: amt }); onto(lot, amt); }
      left -= amt;
      if (have - amt <= EPS) { lot.transit!.delete(token); q.shift(); } else lot.transit!.set(token, have - amt);
    }
    return usd - left;
  };
  const windowSec = opts.windowSec ?? DAY;
  const method = opts.method ?? "fifo";
  const { legs, arbTxs } = netTransactions(swaps, isMoney, isTransit);
  const lots: Lot[] = [];
  const open: Lot[] = [];
  const edges: Edge[] = [];
  let freshBuysUsd = 0;

  /** Open lots stay in exit-time order, so FIFO and LIFO mean what they say even after parked proceeds return. */
  const reopen = (lot: Lot) => {
    if (open.includes(lot)) return;
    let i = open.length;
    while (i > 0 && open[i - 1].ts > lot.ts) i--;
    open.splice(i, 0, lot);
  };
  const expire = (now: number) => {
    for (let i = open.length - 1; i >= 0; i--) if (now - open[i].ts > windowSec || open[i].remaining <= EPS) open.splice(i, 1);
  };

  for (const s of orderSwaps(legs, isMoney)) {
    const fromMoney = isMoney(s.from);
    const toMoney = isMoney(s.to);
    expire(s.ts);
    if (fromMoney && toMoney) continue; // SOL <-> stable: proceeds stay tagged

    if (!fromMoney && toMoney && parked.get(s.from)?.length) {
      // Selling a transit asset: parked proceeds become spendable again, keeping their original tag.
      const released = unpark(s.from, s.usd, s.ts, (lot, amt) => {
        if (s.ts - lot.ts > windowSec) { edges.push(heldEdge(lot, s.from, amt, windowSec)); return; } // held through the window
        lot.remaining += amt;
        reopen(lot);
      });
      if (s.usd - released <= EPS) continue;
      const rest = s.usd - released;
      const lot: Lot = { token: s.from, usd: rest, ts: s.ts, tx: s.tx, dex: s.dex ?? null, remaining: rest, firstUseLag: null, direct: false, idx: lots.length };
      lots.push(lot);
      open.push(lot);
      continue;
    }

    if (!fromMoney && toMoney) {
      const lot: Lot = { token: s.from, usd: s.usd, ts: s.ts, tx: s.tx, dex: s.dex ?? null, remaining: s.usd, firstUseLag: null, direct: false, idx: lots.length };
      lots.push(lot);
      open.push(lot);
      continue;
    }

    if (!fromMoney && !toMoney) {
      // Selling a transit asset directly into B: parked proceeds go to B under their original tag.
      let usd = s.usd;
      if (parked.get(s.from)?.length) {
        usd -= unpark(s.from, s.usd, s.ts, (lot, amt) => {
          if (s.ts - lot.ts > windowSec) { edges.push(heldEdge(lot, s.from, amt, windowSec)); return; } // held through the window
          if (lot.firstUseLag === null) lot.firstUseLag = s.ts - lot.ts;
          edges.push({ src: lot.token, dst: s.to, usd: amt, lag: s.ts - lot.ts, sellTs: lot.ts, sellTx: lot.tx, buyTx: s.tx, srcDex: lot.dex, dstDex: s.dex ?? null, direct: false, lot: lot.idx });
        });
        if (usd <= EPS) continue;
      }
      if (isTransit(s.to) && !isTransit(s.from)) {
        // Proceeds of A parked in a transit asset (e.g. its pool's WBTC quote): decide later.
        const lot: Lot = { token: s.from, usd, ts: s.ts, tx: s.tx, dex: s.dex ?? null, remaining: 0, firstUseLag: null, direct: true, idx: lots.length };
        lots.push(lot);
        park(lot, s.to, usd);
        continue;
      }
      // Direct token-to-token swap: the proceeds of A go straight into B.
      edges.push({ src: s.from, dst: s.to, usd, lag: 0, sellTs: s.ts, sellTx: s.tx, buyTx: s.tx, srcDex: s.dex ?? null, dstDex: s.dex ?? null, direct: true, lot: lots.length });
      lots.push({ token: s.from, usd, ts: s.ts, tx: s.tx, dex: s.dex ?? null, remaining: 0, firstUseLag: 0, direct: true, idx: lots.length });
      continue;
    }

    // money -> token: a buy, funded from open lots first.
    let need = s.usd;
    const available = open.reduce((a, l) => a + l.remaining, 0);
    if (available <= EPS) {
      freshBuysUsd += need;
      continue;
    }
    const take = (lot: Lot, amt: number) => {
      if (amt <= EPS) return;
      lot.remaining -= amt;
      if (lot.firstUseLag === null) lot.firstUseLag = s.ts - lot.ts;
      edges.push({ src: lot.token, dst: s.to, usd: amt, lag: s.ts - lot.ts, sellTs: lot.ts, sellTx: lot.tx, buyTx: s.tx, srcDex: lot.dex, dstDex: s.dex ?? null, direct: false, lot: lot.idx });
    };
    if (method === "fifo" || method === "lifo") {
      for (const lot of method === "fifo" ? open : [...open].reverse()) {
        if (need <= EPS) break;
        const amt = Math.min(lot.remaining, need);
        take(lot, amt);
        need -= amt;
      }
    } else {
      const covered = Math.min(need, available);
      for (const lot of open) take(lot, (covered * lot.remaining) / available);
      need -= covered;
    }
    if (need > EPS) freshBuysUsd += need;
  }
  // Proceeds still parked when the window closed went into the transit asset itself (held).
  // If observation ends before the window closes, they are undecided and produce no edge yet.
  for (const [token, q] of parked) for (const lot of q) {
    const amt = lot.transit?.get(token) ?? 0;
    if (amt <= EPS) continue;
    if (opts.observedUntil !== undefined && opts.observedUntil < lot.ts + windowSec) continue;
    edges.push(heldEdge(lot, token, amt, windowSec));
  }
  return { lots, edges, skippedArbTxs: arbTxs, freshBuysUsd };
}
