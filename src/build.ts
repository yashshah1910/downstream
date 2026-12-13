// Build step: reads followed wallets from SQLite, computes each day's index, and writes the JSON
// snapshots the dashboard reads (web/data). Reads are bounded: one indexed range query per wallet.
import { writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Db } from "./db.ts";
import { ROOT, hasProKey, config } from "./config.ts";
import { computeDayIndex, type DayIndex, type WalletInput } from "./index.ts";
import { botTradeCount, MIN_BOT_TRADE_USD, tapeBots, tapeSellers, tokenMetaMap } from "./follow.ts";
import { isSampled, stratumOf, STRATA } from "./sample.ts";
import { addDays, DAY, dayStart } from "./days.ts";
import { MONEY, netTransactions, type Swap } from "./attribution.ts";
import { api, pro } from "./onchain.ts";
import { refreshTokenizedAssets } from "./rwa.ts";
import { verifyEvidence } from "./verify.ts";
import { dayHours, dayPools } from "./collect.ts";
import { classify, LST, MAJOR, QUOTE, type TokenMeta } from "./tokens.ts";

export const OUT = resolve(ROOT, "web/data");
/** A day needs this many followed wallets to be the one the dashboard opens on. */
export const LATEST_MIN_WALLETS = 200;

/**
 * A followed wallet trading at this pace on day D itself (trades per day over the part of day D seen) is
 * automated. It matches the tape rule (150 trades of $25+ in one day), and once the day has ended it no
 * longer depends on when the wallet was fetched. The follow-up keeps fetching up to BOT_ROWS (900), so the
 * build can show the index at a stricter and a looser pace too.
 */
export const BOT_TRADES_PER_DAY = 150;
export const BOT_PACES = [75, 150, 450];

/** Day-D trades a wallet may show, with `observedSec` of day D seen, before it counts as automated. */
export function botThreshold(perDay: number, observedSec: number): number {
  return perDay * Math.max(3600, Math.min(DAY, observedSec)) / DAY;
}

/** Bands of $25+ transactions on the day's pool tape, for the table showing where the bot line falls. */
export const TAPE_BANDS: [number, number][] = [[1, 9], [10, 49], [50, 149], [150, 449], [450, 999], [1000, Infinity]];

/** Long-tail tape sellers by how many $25+ transactions they made on the tape that day. */
export function tapeBands(db: Db, day: string): { from: number; to: number | null; wallets: number; exitUsd: number }[] {
  const d0 = dayStart(day);
  const sellers = tapeSellers(db, day);
  const counts = new Map<string, number>();
  for (const r of db.prepare(`SELECT wallet, COUNT(DISTINCT tx) n FROM trades WHERE source='pool' AND ts >= ? AND ts < ? AND usd >= ? AND anomalous=0
      GROUP BY wallet`).all(d0, d0 + DAY, MIN_BOT_TRADE_USD) as any[]) counts.set(r.wallet, r.n);
  const out = TAPE_BANDS.map(([from, to]) => ({ from, to: Number.isFinite(to) ? to : null, wallets: 0, exitUsd: 0 }));
  for (const [w, usd] of sellers) {
    const n = counts.get(w) ?? 1;
    const b = out[TAPE_BANDS.findIndex(([a, z]) => n >= a && n <= z)];
    if (b) { b.wallets++; b.exitUsd += usd; }
  }
  return out;
}

/** A busy pool's tape is suspect if it starts this long after the pool could trade, or pauses this long. */
export const HOLE_LATE_SEC = 30 * 60, HOLE_GAP_SEC = 45 * 60;
/** Only pools averaging this many $25+ trades an hour are checked: a quiet pool can pause for an hour. */
export const HOLE_MIN_RATE = 200;

/**
 * Busy pools whose tape for the day has a hole: it starts late (the pool was listed after it launched, or
 * an older fetch was cut short) or pauses for 45+ minutes. Reported in the snapshot and repaired with
 * `backfill DAY --holes`. A tape that simply ends (a drained pool) is not a hole.
 */
export function tapeHoles(db: Db, day: string): { pool: string; from: number; to: number; kind: "late" | "gap" }[] {
  const d0 = dayStart(day), d1 = d0 + DAY, H = 3600;
  const out: { pool: string; from: number; to: number; kind: "late" | "gap" }[] = [];
  const busy = new Map<string, number>(); // pool -> the time its day's tape should start
  for (const r of db.prepare(`SELECT t.pool, COUNT(*) n, MIN(t.ts) a, MAX(t.ts) b, p.created_at c FROM trades t LEFT JOIN pools p ON p.address = t.pool
      WHERE t.source='pool' AND t.ts >= ? AND t.ts < ? GROUP BY t.pool`).all(d0, d1) as any[]) {
    const start = Math.max(d0, r.c ?? d0);
    if (r.n / Math.max(1, (r.b - start) / H) < HOLE_MIN_RATE) continue;
    busy.set(r.pool, start);
    if (r.a - start >= HOLE_LATE_SEC) out.push({ pool: r.pool, from: start, to: r.a, kind: "late" });
  }
  // One pass over the day's tape: every pause of 45+ minutes in a busy pool.
  for (const g of db.prepare(`SELECT pool, prev, ts FROM (SELECT pool, ts, LAG(ts) OVER (PARTITION BY pool ORDER BY ts) prev
      FROM trades WHERE source='pool' AND ts >= ? AND ts < ?) WHERE ts - prev >= ?`).all(d0, d1, HOLE_GAP_SEC) as any[])
    if (busy.has(g.pool)) out.push({ pool: g.pool, from: g.prev, to: g.ts, kind: "gap" });
  // A hole whose every hour a full fetch has read to the end is a real lull, not missing data.
  const ok = new Set((db.prepare("SELECT pool, from_ts FROM tape_verified WHERE from_ts >= ? AND from_ts < ?").all(d0 - H, d1) as any[])
    .map((r) => `${r.pool}|${r.from_ts}`));
  const verified = (h: { pool: string; from: number; to: number }) => {
    for (let t = Math.floor(h.from / H) * H; t < h.to; t += H) if (!ok.has(`${h.pool}|${t}`)) return false;
    return true;
  };
  return out.filter((h) => !verified(h)).sort((x, y) => x.from - y.from);
}

export interface WalletInputs {
  inputs: WalletInput[];
  /** Automated wallets: on the tape, plus sampled ones found in the follow-up. exitUsd is an estimate for all tape sellers. */
  bots: { wallets: number; exitUsd: number };
  tape: { sellers: number; exitUsd: number };
  /** Per stratum: non-bot tape sellers, sampled ones, followed people, and followed wallets found to be bots. */
  response: { population: number[]; sampled: number[]; followed: number[]; bots: number[] };
}

/**
 * $25+ day-D transactions that sold a long-tail token, on netted transactions: a buy routed SOL → PUMP → X is a buy,
 * not a PUMP sale. Groups sellers by activity without counting the buys that retention measures.
 */
export function daySalesOf(swaps: Swap[], d0: number, cl: (t: string) => string): number {
  const net = netTransactions(swaps, (t) => cl(t) === "quote", (t) => ["major", "lst", "stock"].includes(cl(t))).legs;
  // Netted buys come out as MONEY → token (attribution's money sentinel), which is never a sale.
  return botTradeCount(net.filter((s) => s.from !== MONEY && cl(s.from) === "longtail"), d0, d0 + DAY);
}

/**
 * Followed wallets of `day` with their weights, post-stratified: in each stratum, every examined wallet
 * (followed person or followed bot) stands for population / examined tape sellers, where population is the
 * exact count of that stratum's sellers on the tape (tape bots aside). Weights so sum to the known totals,
 * and sellers not followed yet are assumed to be bots at the rate seen among those examined.
 */
export function walletInputs(db: Db, day: string, botPerDay = BOT_TRADES_PER_DAY): WalletInputs {
  const d0 = dayStart(day);
  const sellers = tapeSellers(db, day);
  const tapeBotSet = tapeBots(db, day);
  const follows = db.prepare("SELECT wallet, status, fetched_until FROM follows WHERE day=?").all(day) as any[];
  const q = db.prepare(`SELECT id, ts, tx, pool, dex, from_token, to_token, usd, from_amt, to_amt, anomalous
    FROM trades WHERE wallet=? AND ts >= ? AND ts < ?`);
  const population = STRATA.map(() => 0), sampled = STRATA.map(() => 0), followed = STRATA.map(() => 0), botsN = STRATA.map(() => 0);
  for (const [w, usd] of sellers) {
    if (tapeBotSet.has(w)) continue;
    population[stratumOf(usd)]++;
    if (isSampled(w, day, usd)) sampled[stratumOf(usd)]++;
  }
  const metaMap = tokenMetaMap(db), metaOf = (a: string) => metaMap.get(a) ?? undefined;
  const inputs: WalletInput[] = [];
  const followBots: { usd: number; h: number }[] = [];
  for (const f of follows) {
    const usd = sellers.get(f.wallet);
    if (usd === undefined || !isSampled(f.wallet, day, usd) || tapeBotSet.has(f.wallet)) continue;
    const h = stratumOf(usd);
    if (f.status === "bot") { botsN[h]++; followBots.push({ usd, h }); continue; }
    // Only what the follow-up has seen: tape trades past fetched_until would add edges to an unobserved stretch.
    const swaps: Swap[] = (q.all(f.wallet, d0, Math.min(d0 + 2 * DAY, f.fetched_until + 1)) as any[]).map((r) => ({
      id: r.id, ts: r.ts, tx: r.tx, pool: r.pool, dex: r.dex, from: r.from_token, to: r.to_token, usd: r.usd,
      fromAmt: r.from_amt, toAmt: r.to_amt, anomalous: !!r.anomalous,
    }));
    const dayTrades = botTradeCount(swaps, d0, d0 + DAY);
    const daySales = daySalesOf(swaps, d0, (t) => classify(t, metaOf(t)));
    if (dayTrades >= botThreshold(botPerDay, f.fetched_until - d0)) { botsN[h]++; followBots.push({ usd, h }); continue; }
    followed[h]++;
    inputs.push({ wallet: f.wallet, weight: 1, stratum: h, observedUntil: f.fetched_until, swaps, dayTrades, daySales });
  }
  const factor = population.map((n, h) => (followed[h] + botsN[h] ? n / (followed[h] + botsN[h]) : 0));
  for (const wi of inputs) wi.weight = factor[wi.stratum];
  let tapeBotUsd = 0, total = 0;
  for (const [w, usd] of sellers) { total += usd; if (tapeBotSet.has(w)) tapeBotUsd += usd; }
  const followBotUsd = followBots.reduce((a, b) => a + b.usd * factor[b.h], 0);
  const followBotWallets = followBots.reduce((a, b) => a + factor[b.h], 0);
  return {
    inputs, response: { population, sampled, followed, bots: botsN },
    bots: { wallets: Math.round([...sellers.keys()].filter((w) => tapeBotSet.has(w)).length + followBotWallets), exitUsd: tapeBotUsd + followBotUsd },
    tape: { sellers: sellers.size, exitUsd: total },
  };
}

/** Fill in symbols/FDV for tokens shown on the dashboard that the pool universe did not cover. */
export async function enrichTokens(db: Db, addrs: string[]): Promise<void> {
  const known = new Set((db.prepare("SELECT address FROM tokens WHERE symbol IS NOT NULL").all() as any[]).map((r) => r.address));
  const missing = [...new Set(addrs)].filter((a) => !known.has(a) && !QUOTE[a]);
  const up = db.prepare(`INSERT INTO tokens (address, symbol, name, fdv_usd, mcap_usd, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(address) DO UPDATE SET symbol=COALESCE(excluded.symbol, tokens.symbol), name=COALESCE(excluded.name, tokens.name), fdv_usd=excluded.fdv_usd, mcap_usd=excluded.mcap_usd`);
  for (let i = 0; i < missing.length; i += 30) {
    try {
      const doc = await api.tokensMulti(missing.slice(i, i + 30));
      for (const t of doc.data) {
        const a = t.attributes;
        up.run(a.address, a.symbol ?? null, a.name ?? null, num(a.fdv_usd), num(a.market_cap_usd), Math.floor(Date.now() / 1000));
      }
    } catch (e) {
      console.error(`token enrich failed: ${(e as Error).message.slice(0, 120)}`);
    }
  }
}
/** Some token names arrive HTML-escaped ("W&amp;K"); the dashboard escapes on output, so store plain text. */
const unescapeHtml = (v: string | null): string | null =>
  v == null ? null : v.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e as string]!);
const num = (v: unknown) => { const x = Number(v); return v != null && Number.isFinite(x) ? x : null; };

export interface DaySnapshot extends DayIndex {
  day: string;
  generatedAt: string;
  final: boolean;
  /** bands: long-tail tape sellers by $25+ transactions that day (the tape bot line is 150). */
  tape: { sellers: number; exitUsd: number; bots: number; botExitUsd: number; bands: { from: number; to: number | null; wallets: number; exitUsd: number }[] };
  /** followRate: share of sampled, in-scope sellers that have been examined. The dollar headline waits for 90%. */
  sampling: { strata: { name: string; p: number; sampled: number; followed: number; bots: number }[]; followed: number; bots: number; sampled: number; followRate: number };
  sensitivity: {
    prorataTopPairs: { src: string; dst: string; fifoUsd: number; prorataUsd: number }[];
    window1h: number; window6h: number; window24h: number;
    /** Retention when buys spend the newest proceeds first; with FIFO it brackets the day-edge effect. */
    lifoRetention: number;
    retentionRange: [number, number];
    /**
     * The day restricted to sellers on the previous day's pools, at the headline's horizon: how much of a
     * day-on-day change survives when the frame is held fixed. Null when the previous day has no tape.
     */
    samePools?: { day: string; pools: number; wallets: number; retention: number } | null;
    /** Retention with other bot paces (trades a day); the headline uses BOT_TRADES_PER_DAY. */
    botCutoffs: { perDay: number; wallets: number; retention: number; headline: boolean }[];
  };
  tokens: Record<string, { symbol: string | null; name: string | null; cls: string; fdvUsd: number | null }>;
  verification: { checked: number; ok: number; failures: { sellTx: string; buyTx: string; detail: string }[]; rpc: string;
    /** Confirmed pairs whose buy spent more money than the wallet held before the sale ("needed"), or not ("had"). */
    funding?: { needed: number; had: number; unknown: number; neededAll?: number } } | null;
  backfill: boolean;
  /** pools: distinct pools on the day's tape; hourlyPools: per UTC hour; capped: pool-hours a backfill could not finish. */
  source: { pools: number; liveFrom: number; hourlyPools: number[]; capped: { pool: string; from: number; rows: number }[];
    /** Busy pools whose tape starts late or pauses 45+ minutes (see tapeHoles). */
    holes?: { pool: string; from: number; to: number; kind: "late" | "gap" }[];
    /** How complete the tape is: pool-hours read to the end, and followed sellers' trades found on it (tapeCompleteness). */
    completeness?: TapeCompleteness };
  inProgress: boolean;
  /** Median time (unix s) up to which followed wallets' trades are known; on a provisional day, numbers hold "so far". */
  observedThrough: number | null;
}

/** Pools on a day's tape with a long-tail side (pools of majors, stocks or money alone are polled but hold no long-tail sellers). */
function longtailPools(db: Db, d0: number, meta: (a: string) => TokenMeta | undefined): Set<string> {
  const rows = db.prepare("SELECT DISTINCT pool, from_token a, to_token b FROM trades WHERE source='pool' AND ts >= ? AND ts < ?").all(d0, d0 + DAY) as any[];
  return new Set(rows.filter((r) => classify(r.a, meta(r.a)) === "longtail" || classify(r.b, meta(r.b)) === "longtail").map((r) => r.pool));
}

export interface TapeCompleteness { hoursRead: number; hours: number; followedTrades: number; onTape: number; usdOnTape: number }

/**
 * Two measures of whether the day's tape is complete. (1) Of the pool-hours in the day's frame, how many a fetch
 * read to the end (tape_verified). (2) An independent check: of the $25+ buys that followed (non-bot) sellers
 * made that day in the frame's pools, found through their own wallet histories, the share also on the pool tape,
 * by count and by dollars. A trade a wallet history shows but the tape lacks is a trade the tape missed. Only buys
 * count: a wallet enters the sample through a sale on the tape, so its sales are partly on the tape by construction.
 */
export function tapeCompleteness(db: Db, day: string): TapeCompleteness {
  const d0 = dayStart(day), d1 = d0 + DAY;
  const hrs = dayHours(db, day);
  const created = new Map(dayPools(db, day).map((p) => [p.address, p.created_at ?? 0]));
  const q = db.prepare("SELECT pool, source, usd, ts FROM trades WHERE wallet=? AND ts>=? AND ts<? AND anomalous=0 AND usd>=? AND kind='buy'");
  let followedTrades = 0, onTape = 0, usdAll = 0, usdOn = 0;
  for (const { wallet } of db.prepare("SELECT wallet FROM follows WHERE day=? AND status<>'bot'").all(day) as any[]) {
    for (const t of q.all(wallet, d0, d1, MIN_TAPE_CHECK_USD) as any[]) {
      if (!created.has(t.pool) || t.ts < (created.get(t.pool) as number)) continue;
      followedTrades++; usdAll += t.usd;
      if (t.source === "pool") { onTape++; usdOn += t.usd; }
    }
  }
  return { hoursRead: hrs.filter((h) => h.verified).length, hours: hrs.length, followedTrades, onTape, usdOnTape: usdAll ? usdOn / usdAll : 1 };
}
/** A little above the tape's $25 floor, so trades CoinGecko values slightly differently by endpoint are not counted as misses. */
const MIN_TAPE_CHECK_USD = 26.25;

export async function buildDay(db: Db, day: string, enrich = hasProKey(), verify = true): Promise<DaySnapshot | null> {
  const { inputs, bots, tape, response } = walletInputs(db, day);
  if (!inputs.length) return null;
  if (enrich) await refreshTokenizedAssets(db, (s) => console.log(s)).catch((e) => console.error(`stock list: ${e.message}`));
  let metaMap = tokenMetaMap(db);
  const meta = (a: string): TokenMeta | undefined => metaMap.get(a) ?? undefined;
  const d0 = dayStart(day);
  const fifo = computeDayIndex(inputs, { dayStart: d0, meta, bootstrap: 500, examined: response.followed.map((f, i) => f + response.bots[i]) });
  const horizonSec = fifo.rates.horizonHours * 3600; // every variant is read at the headline's horizon
  const pr = computeDayIndex(inputs, { dayStart: d0, meta, method: "prorata", bootstrap: 0, horizonSec });
  const lifo = computeDayIndex(inputs, { dayStart: d0, meta, method: "lifo", bootstrap: 0, horizonSec });
  const botCutoffs = BOT_PACES.map((perDay) => {
    const r = perDay === BOT_TRADES_PER_DAY ? fifo
      : computeDayIndex(walletInputs(db, day, perDay).inputs, { dayStart: d0, meta, bootstrap: 0, horizonSec });
    return { perDay, wallets: r.coverage.wallets, retention: r.rates.retention, headline: perDay === BOT_TRADES_PER_DAY };
  });
  // Frame check: only sellers who sold on one of the previous day's tape pools.
  const prevDay = addDays(day, -1), p0 = dayStart(prevDay);
  const prevPools = longtailPools(db, p0, meta);
  let samePools: DaySnapshot["sensitivity"]["samePools"] = null;
  if (prevPools.size) {
    const onPrev = new Set((db.prepare("SELECT DISTINCT wallet, pool FROM trades WHERE source='pool' AND kind='sell' AND ts >= ? AND ts < ?").all(d0, d0 + DAY) as any[])
      .filter((r) => prevPools.has(r.pool)).map((r) => r.wallet));
    const sub = inputs.filter((w) => onPrev.has(w.wallet));
    if (sub.length >= 20) {
      const r = computeDayIndex(sub, { dayStart: d0, meta, bootstrap: 0, horizonSec });
      samePools = { day: prevDay, pools: prevPools.size, wallets: r.coverage.wallets, retention: r.rates.retention };
    }
  }
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  const sampledN = sum(response.sampled), followedN = sum(response.followed), botsN = sum(response.bots);

  const shown = new Set<string>();
  for (const m of fifo.magnets) shown.add(m.token);
  for (const f of fifo.feeders) { shown.add(f.token); if (f.topDest) shown.add(f.topDest); }
  for (const p of fifo.pairs) { shown.add(p.src); shown.add(p.dst); }
  for (const s of fifo.stocks.top) shown.add(s.token);
  for (const [src, s] of Object.entries(fifo.sources)) { shown.add(src); for (const d of s.dests) shown.add(d.token); }
  for (const e of fifo.evidence) { shown.add(e.src); shown.add(e.dst); }
  if (enrich) { await enrichTokens(db, [...shown]); metaMap = tokenMetaMap(db); }

  const prPairs = new Map(pr.pairs.map((p) => [`${p.src}>${p.dst}`, p.usd]));
  const tokens: DaySnapshot["tokens"] = {};
  for (const a of shown) {
    const m = metaMap.get(a);
    tokens[a] = { symbol: unescapeHtml(m?.symbol ?? QUOTE[a] ?? LST[a] ?? MAJOR[a] ?? null), name: unescapeHtml(m?.name ?? null), cls: classify(a, m ?? undefined), fdvUsd: m?.fdvUsd ?? null };
  }
  const lag = (w: string) => fifo.rates.byLag.find((l) => l.within === w)?.retention ?? 0;
  let verification: DaySnapshot["verification"] = null;
  if (verify) {
    const v = await verifyEvidence(db, fifo.evidence, 50, (s) => console.error(s));
    verification = { ...v, rpc: config.rpcUrl.includes("api.mainnet-beta.solana.com") ? "public mainnet RPC" : "configured mainnet RPC" };
  }
  const firstTape = (db.prepare("SELECT MIN(first_seen) m FROM pools").get() as any).m ?? 0;
  const ltPools = longtailPools(db, dayStart(day), meta);
  const tapePools = ltPools.size;
  // Counted over the same long-tail pools as `pools`, so the hourly figure never exceeds the day's count.
  const hourlyPools = new Array(24).fill(0);
  for (const r of db.prepare(`SELECT DISTINCT CAST((ts - ?) / 3600 AS INTEGER) h, pool FROM trades
      WHERE source='pool' AND ts >= ? AND ts < ?`).all(dayStart(day), dayStart(day), dayStart(day) + DAY) as any[]) if (ltPools.has(r.pool)) hourlyPools[r.h]++;
  const capped = (db.prepare("SELECT pool, from_ts, rows FROM tape_gaps WHERE from_ts >= ? AND from_ts < ? ORDER BY from_ts")
    .all(dayStart(day), dayStart(day) + DAY) as any[]).map((r) => ({ pool: r.pool, from: r.from_ts, rows: r.rows }));
  return {
    ...fifo,
    day,
    generatedAt: new Date().toISOString(),
    final: fifo.coverage.windowComplete > 0.999,
    tape: { sellers: tape.sellers, exitUsd: tape.exitUsd, bots: bots.wallets, botExitUsd: bots.exitUsd, bands: tapeBands(db, day) },
    sampling: {
      strata: STRATA.map((s, i) => ({ name: s.name, p: s.p, sampled: response.sampled[i], followed: response.followed[i], bots: response.bots[i] })),
      followed: followedN, bots: botsN, sampled: sampledN, followRate: sampledN ? (followedN + botsN) / sampledN : 0,
    },
    sensitivity: {
      prorataTopPairs: fifo.pairs.slice(0, 10).map((p) => ({ src: p.src, dst: p.dst, fifoUsd: p.usd, prorataUsd: prPairs.get(`${p.src}>${p.dst}`) ?? 0 })),
      window1h: lag("1h"), window6h: lag("6h"), window24h: lag("24h"),
      lifoRetention: lifo.rates.retention,
      retentionRange: [Math.min(fifo.rates.retention, lifo.rates.retention), Math.max(fifo.rates.retention, lifo.rates.retention)],
      botCutoffs,
      samePools,
    },
    tokens,
    verification,
    backfill: firstTape > dayStart(day) + 3600,
    /** Where the tape came from: live polling began at liveFrom; anything earlier was backfilled. */
    source: { pools: tapePools, liveFrom: firstTape, hourlyPools, capped, holes: tapeHoles(db, day), completeness: tapeCompleteness(db, day) },
    /** Built before the day ended: the tape itself is still growing. */
    inProgress: Date.now() / 1000 < dayStart(day) + DAY,
    observedThrough: inputs.length ? [...inputs.map((w) => w.observedUntil)].sort((a, b) => a - b)[Math.floor(inputs.length / 2)] : null,
  };
}

/** CoinGecko's crypto Fear & Greed index, as context for the history chart. */
export async function fearGreed(days = 30): Promise<[string, number, string][] | null> {
  if (!hasProKey()) return null;
  try {
    const r: any = await pro("/global/fear_and_greed_chart", { days });
    return (r.fear_and_greed ?? []).map((p: [number, number, string]) => [new Date(p[0]).toISOString().slice(0, 10), p[1], p[2]]);
  } catch {
    return null;
  }
}

export function writeSnapshot(snap: DaySnapshot, fng?: [string, number, string][] | null): void {
  mkdirSync(resolve(OUT, "days"), { recursive: true });
  writeFileSync(resolve(OUT, "days", `${snap.day}.json`), JSON.stringify(snap));
  const idxPath = resolve(OUT, "index.json");
  const idx = existsSync(idxPath) ? JSON.parse(readFileSync(idxPath, "utf8")) : { days: [] };
  const row = {
    day: snap.day, final: snap.final, retention: snap.rates.retention, redeployed: snap.rates.redeployed,
    retentionCI: snap.rates.retentionCI, byClass: snap.rates.byClass, parked: snap.rates.inTransit, reloadMin: snap.reload.medianMinutes,
    wallets: snap.coverage.wallets, exitUsd: snap.coverage.exitUsdWeighted, stocksShare: snap.stocks.share, backfill: snap.backfill, inProgress: snap.inProgress,
    followRate: snap.sampling.followRate, retentionRange: snap.sensitivity.retentionRange,
    horizonHours: snap.rates.horizonHours,
    // Retention within an hour is observed on every day, provisional or not: the like-for-like series.
    ret1h: snap.rates.byLag.find((l) => l.within === "1h")?.retention ?? null,
    /** Retention at each shorter window, so a provisional day can be compared with a final one like for like. */
    retByLag: Object.fromEntries(snap.rates.byLag.filter((l) => l.coverage > 0).map((l) => [l.within, l.retention])),
    botRange: snap.sensitivity.botCutoffs.length
      ? [Math.min(...snap.sensitivity.botCutoffs.map((b) => b.retention)), Math.max(...snap.sensitivity.botCutoffs.map((b) => b.retention))] : null,
    /** Retention at each follow-up bot pace (trades a day), so the day-on-day change can be checked at every pace. */
    botCuts: Object.fromEntries(snap.sensitivity.botCutoffs.map((b) => [b.perDay, b.retention])),
    verified: snap.verification ? [snap.verification.ok, snap.verification.checked] : null,
    /** Exit-dollar share of each activity group, so the next day can be re-weighted to this day's seller mix. */
    mix: Object.fromEntries(snap.byActivity.map((g) => [g.group, g.exitUsd / (snap.byActivity.reduce((a, x) => a + x.exitUsd, 0) || 1)])),
  };
  idx.days = [...idx.days.filter((d: any) => d.day !== snap.day), row].sort((a: any, b: any) => a.day.localeCompare(b.day));
  // The front page opens on the latest well-covered day read at 24 hours; failing that, the latest
  // well-covered day; failing that, the best-covered day so far.
  // A day read at 24 hours is preferred: a provisional day read at one hour is not the index's headline.
  idx.latest = idx.days.filter((d: any) => d.wallets >= LATEST_MIN_WALLETS && (d.horizonHours ?? 24) === 24).at(-1)?.day
    ?? idx.days.filter((d: any) => d.wallets >= LATEST_MIN_WALLETS).at(-1)?.day
    ?? [...idx.days].sort((a: any, b: any) => b.wallets - a.wallets)[0]?.day ?? snap.day;
  if (fng?.length) idx.fearGreed = fng;
  idx.generatedAt = new Date().toISOString();
  writeFileSync(idxPath, JSON.stringify(idx, null, 1));
}
