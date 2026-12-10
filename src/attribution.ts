// FIFO proceeds tagging: links a wallet's sell of token A to what it buys next with that money.
//
// For one wallet, trades are walked in time order:
//   - selling token A for money (SOL or a USD stablecoin) opens a "lot": $X of A-proceeds at time t;
//   - buying token B with money consumes open lots, oldest first (FIFO) or proportionally (pro-rata),
//     creating edges A -> B with a USD amount and a lag;
//   - a direct A -> B swap is an edge on its own (lag 0);
//   - money -> money swaps (SOL <-> USDC) change nothing: proceeds stay tagged;
//   - a lot still open `windowSec` after it was created is closed as "not redeployed".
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
}

export type Method = "fifo" | "prorata";

export interface AttributionOptions {
  isMoney: (token: string) => boolean;
  windowSec?: number;
  method?: Method;
}

export interface AttributionResult {
  lots: Lot[];
  edges: Edge[];
  skippedArbTxs: number;
  freshBuysUsd: number; // buys not covered by any open lot (money that was already in the wallet)
}

const DAY = 86_400;
const EPS = 1e-9;

/** Transactions that buy and sell the same token in one go (arbitrage, MEV, routing loops) carry no intent. */
export function arbTxs(swaps: Swap[], isMoney: (t: string) => boolean): Set<string> {
  const byTx = new Map<string, { in: Set<string>; out: Set<string> }>();
  for (const s of swaps) {
    const e = byTx.get(s.tx) ?? { in: new Set(), out: new Set() };
    e.out.add(s.from);
    e.in.add(s.to);
    byTx.set(s.tx, e);
  }
  const bad = new Set<string>();
  for (const [tx, e] of byTx) {
    for (const t of e.out) if (!isMoney(t) && e.in.has(t)) bad.add(tx);
  }
  return bad;
}

/** Order: time, then within a transaction (or same second) exits before buys, so a routed A->SOL->B nets to A->B. */
export function orderSwaps(swaps: Swap[], isMoney: (t: string) => boolean): Swap[] {
  const rank = (s: Swap) => (!isMoney(s.from) ? 0 : 1);
  return [...swaps].sort((a, b) => a.ts - b.ts || rank(a) - rank(b) || a.id.localeCompare(b.id));
}

export function attribute(swaps: Swap[], opts: AttributionOptions): AttributionResult {
  const { isMoney } = opts;
  const windowSec = opts.windowSec ?? DAY;
  const method = opts.method ?? "fifo";
  const bad = arbTxs(swaps, isMoney);
  const lots: Lot[] = [];
  const open: Lot[] = [];
  const edges: Edge[] = [];
  let freshBuysUsd = 0;

  const expire = (now: number) => {
    for (let i = open.length - 1; i >= 0; i--) if (now - open[i].ts > windowSec || open[i].remaining <= EPS) open.splice(i, 1);
  };

  for (const s of orderSwaps(swaps, isMoney)) {
    if (bad.has(s.tx) || s.anomalous || !(s.usd > 0)) continue;
    const fromMoney = isMoney(s.from);
    const toMoney = isMoney(s.to);
    expire(s.ts);
    if (fromMoney && toMoney) continue; // SOL <-> stable: proceeds stay tagged

    if (!fromMoney && toMoney) {
      const lot: Lot = { token: s.from, usd: s.usd, ts: s.ts, tx: s.tx, dex: s.dex ?? null, remaining: s.usd, firstUseLag: null, direct: false };
      lots.push(lot);
      open.push(lot);
      continue;
    }

    if (!fromMoney && !toMoney) {
      // Direct token-to-token swap: the proceeds of A go straight into B.
      lots.push({ token: s.from, usd: s.usd, ts: s.ts, tx: s.tx, dex: s.dex ?? null, remaining: 0, firstUseLag: 0, direct: true });
      edges.push({ src: s.from, dst: s.to, usd: s.usd, lag: 0, sellTs: s.ts, sellTx: s.tx, buyTx: s.tx, srcDex: s.dex ?? null, dstDex: s.dex ?? null, direct: true });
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
      edges.push({ src: lot.token, dst: s.to, usd: amt, lag: s.ts - lot.ts, sellTs: lot.ts, sellTx: lot.tx, buyTx: s.tx, srcDex: lot.dex, dstDex: s.dex ?? null, direct: false });
    };
    if (method === "fifo") {
      for (const lot of open) {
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
  return { lots, edges, skippedArbTxs: bad.size, freshBuysUsd };
}
