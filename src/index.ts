// The daily index: turns followed wallets' trades into the headline numbers for one UTC day.
// Pure with respect to its inputs (a list of followed wallets with weights and their trades),
// so it is unit-tested on fixtures; `buildDay` in build.ts feeds it from SQLite.
import { attribute, inTransitAt, type Edge, type Lot, type Swap, type Method } from "./attribution.ts";
import { classify, LAUNCHPAD_DEX, launchpadFromMint, type TokenClass, type TokenMeta } from "./tokens.ts";
import { bootstrapRatio, bootstrapRatioDiff, weightedMedian } from "./stats.ts";

export const DAY = 86_400;
/** Magnets, feeders and pairs need this many distinct followed wallets: one wallet's trade is an anecdote. */
/** Wallets selling one identical amount of a token that mark the sales as a bundle or airdrop being sold. */
export const SAME_SIZE_WALLETS = 5;
export const MIN_WALLETS = 3;

export interface WalletInput {
  wallet: string;
  weight: number; // 1 / inclusion probability
  stratum: number;
  observedUntil: number; // unix s: trades are known up to here
  swaps: Swap[];
  /** $25+ transactions on day D (the bot rule's unit). */
  dayTrades?: number;
  /** $25+ day-D transactions that sold a token (money in no transaction's "from"): groups sellers by activity.
   * Sales only, because buys are what retention measures: grouping by all trades would tie a seller's group to the outcome. */
  daySales?: number;
}

/** Seller activity bands, by $25+ transactions on day D (150+ is a bot and never reaches the index). */
export const ACTIVITY_BANDS: [string, number, number][] = [["Casual (1–4 sales that day)", 1, 4], ["Active (5–24)", 5, 24], ["Very active (25 or more)", 25, Infinity]];

export interface GroupRates { group: string; exitUsd: number; lots: number; wallets: number; retention: number; retentionCI: [number, number] | null; redeployed: number; other: number; medianReloadMin: number | null }

export type DestClass = "same" | "longtail" | "major" | "stock" | "lst";
export const DEST_CLASSES: DestClass[] = ["longtail", "same", "major", "stock", "lst"];

export interface IndexOptions {
  dayStart: number;
  meta: (addr: string) => TokenMeta | undefined;
  windowSec?: number;
  method?: Method;
  bootstrap?: number;
  /** Force the headline horizon (seconds); by default the longest of 24h/12h/6h/1h observed for half the exit dollars. */
  horizonSec?: number;
  /**
   * Examined wallets per stratum (followed people plus followed bots). Those that add nothing to the ratio (bots,
   * people with no long-tail exit) join the bootstrap as zero units, so each draw's share of them varies as it
   * would in a new sample: the post-stratification weights are then effectively recomputed in every draw.
   */
  examined?: number[];
}

/** Candidate headline horizons, longest first. A provisional day reports the longest one it can support. */
export const HORIZONS = [86_400, 12 * 3600, 6 * 3600, 3600];
/** Share of exit dollars that must have been observed for a horizon before it can be the headline. */
export const HORIZON_MIN_COVERAGE = 0.5;

export interface DayIndex {
  dayStart: number;
  coverage: {
    wallets: number;
    walletsWeighted: number;
    exits: number;
    exitUsd: number; // sample, unweighted
    exitUsdWeighted: number;
    sourceTokens: number;
    windowComplete: number; // share of exit USD whose 24h follow window is fully observed
  };
  rates: {
    /**
     * The headline rates are measured `horizonHours` after each exit, over the exits observed at least that
     * long (horizonCoverage = their share of exit dollars). 24h with full coverage on a final day; shorter on a
     * provisional day, so cut-off follow-ups never count as "not redeployed".
     */
    horizonHours: number;
    horizonCoverage: number;
    redeployed: number; // any destination within the horizon
    /** Parked in a pool's quote asset (WBTC, a stock) at the horizon: neither a purchase nor idle money. At 24 hours, the holds. */
    inTransit: number;
    /** Median over sellers of each one's own retention: what the typical seller did, not the typical dollar. */
    medianSeller: number | null;
    retention: number; // back into long-tail tokens (other or same)
    /** The part of `retention` that came from direct token-to-token swaps (no money in between). */
    retainedBySwap?: number;
    byClass: Record<DestClass, number>;
    notRedeployed: number;
    redeployedCI: [number, number] | null;
    retentionCI: [number, number] | null;
    /** Each bucket is measured over the exits observed for at least that long (coverage: their share of exit dollars). */
    byLag: { within: string; redeployed: number; retention: number; coverage: number }[];
  };
  reload: { medianMinutes: number | null; medianMinutesUsd: number | null; lots: number };
  magnets: Ranked[];
  feeders: Feeder[];
  pairs: Pair[];
  /** rebuyUsd: per row, money that went back into the very token sold (inside its own launchpad's column). */
  launchpads: { rows: string[]; cols: string[]; usd: number[][]; exitUsd: number[]; wallets: number[]; rebuyUsd: number[] };
  stocks: { share: number; usd: number; top: Ranked[] };
  /** Exits that were identical-size sales (see SAME_SIZE_WALLETS): their share of exit dollars, wallets, and retention without them. */
  sameSize: { share: number; wallets: number; retentionWithout: number };
  winnersLosers: GroupRates[];
  /** 95% interval on retention at a profit minus at a loss, resampling wallets with both groups recomputed together. */
  winLoseDiffCI: [number, number] | null;
  /** The same rates for casual, active and very active sellers. */
  byActivity: GroupRates[];
  sources: Record<string, SourceDetail>;
  /** A reproducible sample of edges drawn in proportion to their weighted dollars, for onchain verification. */
  /** lotLeft: share of the sale's proceeds not yet spent (FIFO) on earlier buys when this buy ran (for the funding test). */
  evidence: { wallet: string; src: string; dst: string; usd: number; lagMin: number; sellTx: string; buyTx: string; lotLeft: number }[];
}

export interface Ranked { token: string; usd: number; wallets: number; sources: number; }
/** retention includes rebuys of the token itself; rebuy is that part alone. topDest is the largest other long-tail destination. */
export interface Feeder { token: string; exitUsd: number; wallets: number; redeployed: number; retention: number; rebuy: number; topDest: string | null;
  /** Sales of one identical token amount by many wallets (a launch bundle or airdrop being sold): wallets and share of exit dollars. */
  sameSize?: { wallets: number; share: number } }
export interface Pair { src: string; dst: string; usd: number; wallets: number; medianLagMin: number | null; example: { sellTx: string; buyTx: string } }
export interface SourceDetail { exitUsd: number; wallets: number; dests: { token: string; cls: DestClass; usd: number; wallets: number }[]; otherUsd: number; otherCount: number; transitUsd: number; notRedeployedUsd: number; medianReloadMin: number | null; }

/**
 * A token's launchpad of origin: its vanity mint suffix when it has one (pump.fun mints end in "pump", so a
 * graduated pump.fun token trading on Raydium stays pump.fun), else the launchpad venue of the pool it traded in.
 */
export function launchpadOf(dex: string | null | undefined, mint: string): string {
  return launchpadFromMint(mint) ?? (dex && LAUNCHPAD_DEX[dex]) ?? "Other DEX";
}

export function destClass(src: string, dst: string, meta: IndexOptions["meta"]): DestClass {
  if (src === dst) return "same";
  const c: TokenClass = classify(dst, meta(dst));
  return c === "quote" ? "lst" : c; // quote cannot be a destination (attribution only emits token buys)
}

interface ExitRec { wallet: string; w: number; stratum: number; lot: Lot; edges: Edge[]; heldUsd: number; daySales: number; soldAmt: number | null; soldKnown: boolean; complete: boolean; observedSec: number; pnl: number | null; }

/** Units of `token` a transaction gave up, net, across all its legs (a sale split over several pools). */
export function soldAmount(swaps: Swap[], tx: string, token: string): number | null {
  let out = 0, back = 0, any = false;
  for (const s of swaps) {
    if (s.tx !== tx || s.anomalous) continue;
    if (s.from === token && s.fromAmt) { out += s.fromAmt; any = true; }
    if (s.to === token && s.toAmt) back += s.toAmt;
  }
  return any && out - back > 0 ? out - back : null;
}

/** Round-trip PnL of an exit, using buys of the same token seen earlier in the window (average cost). */
export function roundTripPnl(swaps: Swap[], token: string, sellTs: number, sellUsd: number, sellAmt: number | null | undefined): number | null {
  if (!sellAmt || sellAmt <= 0) return null;
  let units = 0, cost = 0, soldBefore = 0;
  for (const s of swaps) {
    if (s.ts > sellTs) continue;
    if (s.to === token && s.toAmt) { units += s.toAmt; cost += s.usd; }
    if (s.from === token && s.ts < sellTs && s.fromAmt) soldBefore += s.fromAmt;
  }
  const held = units - soldBefore;
  if (units <= 0 || held < sellAmt * 0.999) return null; // part of the position was bought before the window
  return sellUsd - sellAmt * (cost / units);
}

export function computeDayIndex(wallets: WalletInput[], opts: IndexOptions): DayIndex {
  const isMoney = (t: string) => classify(t, opts.meta(t)) === "quote"; // SOL and stablecoins
  // Pass-through assets: majors, LSTs and tokenized stocks often quote a long-tail pool (QEPE/cbBTC,
  // SC/SPCXx). Proceeds landing in them keep their tag; only a hold to the end of the window is a move into them.
  const isTransit = (t: string) => { const c = classify(t, opts.meta(t)); return c === "major" || c === "lst" || c === "stock"; };
  const windowSec = opts.windowSec ?? DAY;
  const d0 = opts.dayStart;
  const d1 = d0 + DAY;
  const exits: ExitRec[] = [];

  for (const wi of wallets) {
    const res = attribute(wi.swaps, { isMoney, isTransit, windowSec, method: opts.method ?? "fifo", observedUntil: wi.observedUntil });
    const byLot = new Map<number, Edge[]>();
    for (const e of res.edges) {
      if (e.lag > windowSec) continue;
      const arr = byLot.get(e.lot) ?? [];
      arr.push(e);
      byLot.set(e.lot, arr);
    }
    // One sale can open several lots (part swapped directly, part to SOL): each gets its share of the amount sold.
    const txLotUsd = new Map<string, number>();
    for (const l of res.lots) txLotUsd.set(`${l.tx}|${l.token}`, (txLotUsd.get(`${l.tx}|${l.token}`) ?? 0) + l.usd);
    const lotAmount = (lot: Lot) => {
      const amt = soldAmount(wi.swaps, lot.tx, lot.token);
      const tot = txLotUsd.get(`${lot.tx}|${lot.token}`) ?? lot.usd;
      return amt === null ? null : amt * (tot > 0 ? lot.usd / tot : 1);
    };
    for (const lot of res.lots) {
      if (lot.ts < d0 || lot.ts >= d1) continue;
      if (classify(lot.token, opts.meta(lot.token)) !== "longtail") continue;
      exits.push({
        // A hold (proceeds still in a pool's quote asset when the window closes) is not a purchase: often the
        // onward leg went through a pool CoinGecko does not index. It is kept apart as "parked", never redeployed.
        wallet: wi.wallet, w: wi.weight, stratum: wi.stratum, lot, daySales: wi.daySales ?? wi.dayTrades ?? 1,
        edges: (byLot.get(lot.idx) ?? []).filter((e) => !e.held),
        heldUsd: (byLot.get(lot.idx) ?? []).filter((e) => e.held).reduce((a, e) => a + e.usd, 0),
        complete: wi.observedUntil >= lot.ts + windowSec,
        observedSec: Math.max(0, Math.min(windowSec, wi.observedUntil - lot.ts)),
        soldKnown: soldAmount(wi.swaps, lot.tx, lot.token) !== null,
        soldAmt: lotAmount(lot),
        pnl: roundTripPnl(wi.swaps, lot.token, lot.ts, lot.usd, lotAmount(lot)),
      });
    }
  }

  const wsum = (f: (x: ExitRec) => number) => exits.reduce((a, x) => a + x.w * f(x), 0);
  const exitW = wsum((x) => x.lot.usd);
  const edgeUsd = (x: ExitRec, pred: (e: Edge) => boolean = () => true) => x.edges.filter(pred).reduce((a, e) => a + e.usd, 0);
  const cls = (e: Edge) => destClass(e.src, e.dst, opts.meta);
  const isRetained = (e: Edge) => { const c = cls(e); return c === "longtail" || c === "same"; };

  // Headline horizon: rates measured H after each exit, over exits observed for at least H.
  const seenFor = (s: number) => exits.filter((x) => x.observedSec >= s);
  const usdOf = (xs: ExitRec[]) => xs.reduce((a, x) => a + x.w * x.lot.usd, 0);
  const H = opts.horizonSec ?? HORIZONS.find((h) => exitW > 0 && usdOf(seenFor(h)) / exitW >= HORIZON_MIN_COVERAGE) ?? HORIZONS[HORIZONS.length - 1];
  const hx = seenFor(H);
  const hW = usdOf(hx);
  const inH = (e: Edge) => e.lag <= H;
  const hsum = (f: (x: ExitRec) => number) => hx.reduce((a, x) => a + x.w * f(x), 0);
  const byClass = Object.fromEntries(DEST_CLASSES.map((c) => [c, hW ? hsum((x) => edgeUsd(x, (e) => inH(e) && cls(e) === c)) / hW : 0])) as Record<DestClass, number>;
  const redeployed = hW ? hsum((x) => edgeUsd(x, inH)) / hW : 0;
  const retention = byClass.longtail + byClass.same;
  // Part of retention is token-for-token swaps in one transaction (TWO into Punch in a TWO/Punch pool): the seller
  // ended up holding the other token, but the pool's quote may have chosen it as much as the seller did.
  const retainedBySwap = hW ? hsum((x) => edgeUsd(x, (e) => inH(e) && e.direct && isRetained(e))) / hW : 0;
  // Proceeds still parked in a pool's quote asset at the horizon (WBTC, a stock): not a choice of asset,
  // and not idle money either. At 24 hours these are the holds; earlier, whatever has not moved on yet.
  const parkedAt = (x: ExitRec) => (H >= windowSec ? x.heldUsd : inTransitAt(x.lot, H, windowSec));
  const inTransit = hW ? hsum(parkedAt) / hW : 0;

  // Bootstrap over wallets (the sampling unit), not over exits, within each sampling stratum.
  const perWallet = new Map<string, { w: number; stratum: number; den: number; any: number; ret: number }>();
  for (const x of exits) {
    const u = perWallet.get(x.wallet) ?? { w: x.w, stratum: x.stratum, den: 0, any: 0, ret: 0 };
    perWallet.set(x.wallet, u);
    if (x.observedSec < H) continue; // counts the wallet, but not toward the headline ratio
    u.den += x.lot.usd;
    u.any += edgeUsd(x, inH);
    u.ret += edgeUsd(x, (e) => inH(e) && isRetained(e));
  }
  const units = [...perWallet.values()];
  // The typical seller: each wallet's own retention, the median over wallets (weighted like everything else).
  const seen = units.filter((u) => u.den > 0);
  const medianSeller = weightedMedian(seen.map((u) => u.ret / u.den), seen.map((u) => u.w));
  const B = opts.bootstrap ?? 500;
  const zeros: { num: number; den: number; w: number; stratum: number }[] = [];
  if (opts.examined) {
    const have = new Map<number, number>();
    for (const u of units) have.set(u.stratum, (have.get(u.stratum) ?? 0) + 1);
    opts.examined.forEach((n, st) => { for (let k = have.get(st) ?? 0; k < n; k++) zeros.push({ num: 0, den: 0, w: 0, stratum: st }); });
  }
  const redeployedCI = B > 0 ? bootstrapRatio([...units.map((u) => ({ num: u.any, den: u.den, w: u.w, stratum: u.stratum })), ...zeros], B, 7) : null;
  const retentionCI = B > 0 ? bootstrapRatio([...units.map((u) => ({ num: u.ret, den: u.den, w: u.w, stratum: u.stratum })), ...zeros], B, 11) : null;

  const byLag = [
    { within: "5m", s: 300 }, { within: "1h", s: 3600 }, { within: "6h", s: 6 * 3600 }, { within: "12h", s: 12 * 3600 }, { within: "24h", s: DAY },
  ].map(({ within, s }) => {
    const xs = seenFor(s), den = usdOf(xs);
    const sum = (pred: (e: Edge) => boolean) => xs.reduce((a, x) => a + x.w * edgeUsd(x, pred), 0);
    return {
      within,
      redeployed: den ? sum((e) => e.lag <= s) / den : 0,
      retention: den ? sum((e) => e.lag <= s && isRetained(e)) / den : 0,
      coverage: exitW ? den / exitW : 0,
    };
  });

  // Every view below is read at the headline horizon too: exits observed that long, edges within it.
  // Otherwise a provisional day's tables would mix 1-hour and 20-hour follow-ups.
  const vx: ExitRec[] = hx.map((x) => ({ ...x, edges: x.edges.filter(inH) }));

  // Reload time: minutes from an exit to its first redeployment into another long-tail token.
  const reloadVals: number[] = [], reloadW: number[] = [], reloadUsdW: number[] = [];
  for (const x of vx) {
    const lt = x.edges.filter((e) => cls(e) === "longtail").map((e) => e.lag);
    if (!lt.length) continue;
    reloadVals.push(Math.min(...lt) / 60);
    reloadW.push(x.w);
    reloadUsdW.push(x.w * x.lot.usd);
  }

  // Identical-size sales: SAME_SIZE_WALLETS or more wallets selling exactly the same amount of one token (to six
  // significant digits) is a launch bundle or an airdrop being sold, not independent traders deciding.
  const sizeKey = (x: ExitRec) => (x.soldAmt && x.soldAmt > 0 ? `${x.lot.token}|${x.soldAmt.toPrecision(6)}` : null);
  const sizeWallets = new Map<string, Set<string>>();
  for (const x of vx) { const k = sizeKey(x); if (k) { const s = sizeWallets.get(k) ?? new Set(); s.add(x.wallet); sizeWallets.set(k, s); } }
  const isSameSize = (x: ExitRec) => { const k = sizeKey(x); return !!k && (sizeWallets.get(k)?.size ?? 0) >= SAME_SIZE_WALLETS; };
  const ssX = hx.filter(isSameSize), restX = hx.filter((x) => !isSameSize(x));
  const usdOfX = (xs: ExitRec[], f: (x: ExitRec) => number) => xs.reduce((a, x) => a + x.w * f(x), 0);
  const sameSize = {
    share: hW ? usdOfX(ssX, (x) => x.lot.usd) / hW : 0,
    wallets: new Set(ssX.map((x) => x.wallet)).size,
    retentionWithout: usdOfX(restX, (x) => x.lot.usd) ? usdOfX(restX, (x) => edgeUsd(x, (e) => inH(e) && isRetained(e))) / usdOfX(restX, (x) => x.lot.usd) : 0,
  };

  // Magnets (destinations, excluding rebuys of the same token), feeders (sources) and pairs.
  const magnetMap = new Map<string, { usd: number; wallets: Set<string>; sources: Set<string> }>();
  const pairMap = new Map<string, { src: string; dst: string; usd: number; wallets: Set<string>; lags: number[]; lw: number[]; example: Edge }>();
  type Src = { exitUsd: number; wallets: Set<string>; any: number; ret: number; same: number; transit: number; ssUsd: number; ssWallets: Set<string>; dests: Map<string, { usd: number; wallets: Set<string> }>; reload: number[]; rw: number[] };
  const srcMap = new Map<string, Src>();
  for (const x of vx) {
    const s: Src = srcMap.get(x.lot.token) ?? { exitUsd: 0, wallets: new Set(), any: 0, ret: 0, same: 0, transit: 0, ssUsd: 0, ssWallets: new Set(), dests: new Map(), reload: [], rw: [] };
    s.exitUsd += x.w * x.lot.usd;
    if (isSameSize(x)) { s.ssUsd += x.w * x.lot.usd; s.ssWallets.add(x.wallet); }
    s.wallets.add(x.wallet);
    s.any += x.w * edgeUsd(x);
    s.ret += x.w * edgeUsd(x, isRetained);
    s.same += x.w * edgeUsd(x, (e) => e.src === e.dst);
    s.transit += x.w * parkedAt(x);
    const lt = x.edges.filter((e) => cls(e) === "longtail").map((e) => e.lag);
    if (lt.length) { s.reload.push(Math.min(...lt) / 60); s.rw.push(x.w); }
    srcMap.set(x.lot.token, s);
    for (const e of x.edges) {
      const d = s.dests.get(e.dst) ?? { usd: 0, wallets: new Set() };
      d.usd += x.w * e.usd;
      d.wallets.add(x.wallet);
      s.dests.set(e.dst, d);
      if (e.src === e.dst || e.held) continue;
      const k = `${e.src}>${e.dst}`;
      const p = pairMap.get(k) ?? { src: e.src, dst: e.dst, usd: 0, wallets: new Set(), lags: [], lw: [], example: e };
      p.usd += x.w * e.usd;
      p.wallets.add(x.wallet);
      p.lags.push(e.lag / 60);
      p.lw.push(x.w * e.usd);
      if (e.usd > p.example.usd) p.example = e;
      pairMap.set(k, p);
      if (cls(e) !== "longtail") continue; // magnets are long-tail tokens; majors and stocks have their own views
      const m = magnetMap.get(e.dst) ?? { usd: 0, wallets: new Set(), sources: new Set() };
      m.usd += x.w * e.usd;
      m.wallets.add(x.wallet);
      m.sources.add(e.src);
      magnetMap.set(e.dst, m);
    }
  }
  const magnets: Ranked[] = [...magnetMap].map(([token, m]) => ({ token, usd: m.usd, wallets: m.wallets.size, sources: m.sources.size }))
    .filter((m) => m.wallets >= MIN_WALLETS).sort((a, b) => b.usd - a.usd).slice(0, 25);
  const feeders: Feeder[] = [...srcMap].map(([token, s]) => {
    let top: string | null = null, topUsd = 0;
    for (const [d, v] of s.dests) if (d !== token && destClass(token, d, opts.meta) === "longtail" && v.usd > topUsd) { top = d; topUsd = v.usd; }
    return { token, exitUsd: s.exitUsd, wallets: s.wallets.size, redeployed: s.exitUsd ? s.any / s.exitUsd : 0, retention: s.exitUsd ? s.ret / s.exitUsd : 0, rebuy: s.exitUsd ? s.same / s.exitUsd : 0, topDest: top,
      ...(s.ssWallets.size ? { sameSize: { wallets: s.ssWallets.size, share: s.exitUsd ? s.ssUsd / s.exitUsd : 0 } } : {}) };
  }).filter((f) => f.wallets >= MIN_WALLETS).sort((a, b) => b.exitUsd - a.exitUsd).slice(0, 25);
  const pairs: Pair[] = [...pairMap.values()].filter((p) => p.wallets.size >= MIN_WALLETS).map((p) => ({
    src: p.src, dst: p.dst, usd: p.usd, wallets: p.wallets.size, medianLagMin: weightedMedian(p.lags, p.lw),
    example: { sellTx: p.example.sellTx, buyTx: p.example.buyTx },
  })).sort((a, b) => b.usd - a.usd).slice(0, 40);

  const sources: Record<string, SourceDetail> = {};
  // Token pages follow the same three-wallet rule as the tables.
  for (const [token, s] of [...srcMap].filter(([, s]) => s.wallets.size >= MIN_WALLETS).sort((a, b) => b[1].exitUsd - a[1].exitUsd).slice(0, 60)) {
    const all = [...s.dests].map(([d, v]) => ({ token: d, cls: destClass(token, d, opts.meta), usd: v.usd, wallets: v.wallets.size })).sort((a, b) => b.usd - a.usd);
    sources[token] = {
      exitUsd: s.exitUsd, wallets: s.wallets.size,
      dests: all.slice(0, 12),
      // Everything past the top 12, so a token page's bars add up to its exits.
      otherUsd: all.slice(12).reduce((a, d) => a + d.usd, 0), otherCount: Math.max(0, all.length - 12),
      transitUsd: s.transit,
      notRedeployedUsd: Math.max(0, s.exitUsd - s.any - s.transit),
      medianReloadMin: weightedMedian(s.reload, s.rw),
    };
  }

  // Launchpad switching: where the exited token traded (its launchpad) x where the money went.
  const rowsSet = new Map<string, number>();
  const rowWallets = new Map<string, Set<string>>();
  const COLS_TAIL = ["Majors", "Tokenized stocks", "LSTs", "In transit", "Not redeployed"];
  const colSet = new Map<string, number>();
  const cells = new Map<string, number>();
  const rebuy = new Map<string, number>();
  for (const x of vx) {
    const row = launchpadOf(x.lot.dex, x.lot.token);
    rowsSet.set(row, (rowsSet.get(row) ?? 0) + x.w * x.lot.usd);
    rowWallets.set(row, (rowWallets.get(row) ?? new Set<string>()).add(x.wallet));
    let used = 0;
    for (const e of x.edges) {
      const c = cls(e);
      if (c === "same") rebuy.set(row, (rebuy.get(row) ?? 0) + x.w * e.usd);
      const col = c === "major" ? "Majors" : c === "stock" ? "Tokenized stocks" : c === "lst" ? "LSTs" : launchpadOf(e.dstDex, e.dst);
      if (!COLS_TAIL.includes(col)) colSet.set(col, (colSet.get(col) ?? 0) + x.w * e.usd);
      cells.set(`${row}|${col}`, (cells.get(`${row}|${col}`) ?? 0) + x.w * e.usd);
      used += e.usd;
    }
    const transit = Math.min(Math.max(0, x.lot.usd - used), parkedAt(x));
    cells.set(`${row}|In transit`, (cells.get(`${row}|In transit`) ?? 0) + x.w * transit);
    const rest = Math.max(0, x.lot.usd - used - transit);
    cells.set(`${row}|Not redeployed`, (cells.get(`${row}|Not redeployed`) ?? 0) + x.w * rest);
  }
  const rows = [...rowsSet].sort((a, b) => b[1] - a[1]).map(([r]) => r).slice(0, 8);
  // The top 7 launchpad columns; the rest fold into one, so every row still adds up to its exits.
  const ranked = [...colSet].sort((a, b) => b[1] - a[1]).map(([c]) => c);
  const keep = new Set(ranked.slice(0, 7));
  if (ranked.length > 7) {
    for (const k of [...cells.keys()]) {
      const [r, c] = k.split("|");
      if (COLS_TAIL.includes(c) || keep.has(c)) continue;
      cells.set(`${r}|Other launchpads`, (cells.get(`${r}|Other launchpads`) ?? 0) + (cells.get(k) ?? 0));
    }
  }
  const cols = [...ranked.slice(0, 7), ...(ranked.length > 7 ? ["Other launchpads"] : []), ...COLS_TAIL];
  const launchpads = {
    rows, cols, exitUsd: rows.map((r) => rowsSet.get(r) ?? 0), wallets: rows.map((r) => rowWallets.get(r)?.size ?? 0), rebuyUsd: rows.map((r) => rebuy.get(r) ?? 0),
    usd: rows.map((r) => cols.map((c) => cells.get(`${r}|${c}`) ?? 0)),
  };

  const stockMap = new Map<string, { usd: number; wallets: Set<string>; sources: Set<string> }>();
  for (const x of vx) for (const e of x.edges) {
    if (cls(e) !== "stock") continue;
    const m = stockMap.get(e.dst) ?? { usd: 0, wallets: new Set(), sources: new Set() };
    m.usd += x.w * e.usd; m.wallets.add(x.wallet); m.sources.add(e.src);
    stockMap.set(e.dst, m);
  }
  const stockUsd = [...stockMap.values()].reduce((a, m) => a + m.usd, 0);

  const group = (name: string, pred: (x: ExitRec) => boolean) => {
    const xs = vx.filter(pred);
    const den = xs.reduce((a, x) => a + x.w * x.lot.usd, 0);
    const per = new Map<string, { num: number; den: number; w: number; stratum: number }>();
    for (const x of xs) {
      const u = per.get(x.wallet) ?? { num: 0, den: 0, w: x.w, stratum: x.stratum };
      u.den += x.lot.usd; u.num += edgeUsd(x, isRetained);
      per.set(x.wallet, u);
    }
    const vals: number[] = [], ws: number[] = [];
    for (const x of xs) {
      const lt = x.edges.filter((e) => cls(e) === "longtail").map((e) => e.lag);
      if (lt.length) { vals.push(Math.min(...lt) / 60); ws.push(x.w); }
    }
    return {
      group: name, exitUsd: den, lots: xs.length, wallets: per.size,
      retentionCI: B > 0 ? bootstrapRatio([...per.values()], B, 13) : null,
      redeployed: den ? xs.reduce((a, x) => a + x.w * edgeUsd(x), 0) / den : 0,
      retention: den ? xs.reduce((a, x) => a + x.w * edgeUsd(x, isRetained), 0) / den : 0,
      other: den ? xs.reduce((a, x) => a + x.w * edgeUsd(x, (e) => cls(e) === "longtail"), 0) / den : 0,
      medianReloadMin: weightedMedian(vals, ws),
    };
  };

  // Evidence sample, drawn with probability proportional to weighted dollars (Efraimidis–Spirakis keys
  // ln(u)/size with a stable pseudo-random u per edge), so the share confirmed estimates a dollar-weighted rate.
  // Drawn from the flows the headline counts: exits observed for the horizon, edges within it (holds are not flows).
  const all: (DayIndex["evidence"][number] & { key: number })[] = [];
  // lotLeft: the share of the sale transaction's proceeds (all the lots it opened) not yet spent on other buys
  // before this one, so the funding test subtracts only money still in the wallet.
  const saleSpend = new Map<string, { total: number; spends: { t: number; buyTx: string; usd: number }[] }>();
  for (const x of vx) {
    const k = `${x.wallet}|${x.lot.tx}`;
    const v = saleSpend.get(k) ?? { total: 0, spends: [] };
    v.total += x.lot.usd;
    for (const e of x.edges) v.spends.push({ t: x.lot.ts + e.lag, buyTx: e.buyTx, usd: e.usd });
    saleSpend.set(k, v);
  }
  for (const x of vx) {
    const sale = saleSpend.get(`${x.wallet}|${x.lot.tx}`)!;
    for (const e of x.edges) {
      const t = x.lot.ts + e.lag;
      const spent = sale.spends.reduce((a, s) => a + (s.t < t && s.buyTx !== e.buyTx ? s.usd : 0), 0);
      const lotLeft = sale.total > 0 ? Math.max(0, 1 - spent / sale.total) : 1;
      if (e.usd < 1) continue;
      const u = (hash32(`${e.sellTx}|${e.buyTx}|${e.dst}`) + 0.5) / 2 ** 32;
      all.push({ wallet: x.wallet, src: e.src, dst: e.dst, usd: e.usd, lagMin: e.lag / 60, sellTx: e.sellTx, buyTx: e.buyTx, lotLeft, key: Math.log(u) / (x.w * e.usd) });
    }
  }
  const evidence = all.sort((a, b) => b.key - a.key).slice(0, 60).map(({ key, ...e }) => e);

  const completeUsd = wsum((x) => (x.complete ? x.lot.usd : 0));
  return {
    dayStart: d0,
    coverage: {
      wallets: perWallet.size,
      walletsWeighted: units.reduce((a, u) => a + u.w, 0),
      exits: exits.length,
      exitUsd: exits.reduce((a, x) => a + x.lot.usd, 0),
      exitUsdWeighted: exitW,
      sourceTokens: srcMap.size,
      windowComplete: exitW ? completeUsd / exitW : 0,
    },
    rates: { horizonHours: H / 3600, horizonCoverage: exitW ? hW / exitW : 0, redeployed, retention, retainedBySwap, medianSeller, byClass, inTransit, notRedeployed: Math.max(0, 1 - redeployed - inTransit), redeployedCI, retentionCI, byLag },
    reload: { medianMinutes: weightedMedian(reloadVals, reloadW), medianMinutesUsd: weightedMedian(reloadVals, reloadUsdW), lots: reloadVals.length },
    magnets, feeders, pairs, launchpads, sameSize,
    stocks: {
      share: hW ? stockUsd / hW : 0, usd: stockUsd,
      top: [...stockMap].map(([token, m]) => ({ token, usd: m.usd, wallets: m.wallets.size, sources: m.sources.size }))
        .filter((m) => m.wallets >= MIN_WALLETS).sort((a, b) => b.usd - a.usd).slice(0, 10),
    },
    winLoseDiffCI: B > 0 ? (() => {
      const per = new Map<string, { numA: number; denA: number; numB: number; denB: number; w: number; stratum: number }>();
      for (const x of vx) {
        if (x.pnl === null) continue;
        const u = per.get(x.wallet) ?? { numA: 0, denA: 0, numB: 0, denB: 0, w: x.w, stratum: x.stratum };
        if (x.pnl > 0) { u.denA += x.lot.usd; u.numA += edgeUsd(x, isRetained); } else { u.denB += x.lot.usd; u.numB += edgeUsd(x, isRetained); }
        per.set(x.wallet, u);
      }
      return bootstrapRatioDiff([...per.values()], B, 17);
    })() : null,
    winnersLosers: [
      group("Sold at a profit", (x) => x.pnl !== null && x.pnl > 0),
      group("Sold at a loss", (x) => x.pnl !== null && x.pnl <= 0),
      // Sales whose token amount CoinGecko did not report can't be priced against a cost: left out here.
      group("Bought before the window", (x) => x.pnl === null && x.soldKnown),
    ],
    byActivity: ACTIVITY_BANDS.map(([name, lo, hi]) => group(name, (x) => Math.max(1, x.daySales) >= lo && x.daySales <= hi)),
    sources,
    evidence,
  };
}

function hash32(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
