// Wallet follow-up: for each sampled seller of day D, pull every trade the wallet made from D 00:00 UTC
// until 24h after the end of D (CoinGecko /onchain/networks/solana/wallets/{addr}/trades, Analyst plan).
// Fetches are incremental: a wallet is fetched once the day has ended, and topped up once the window closes.
import type { Db } from "./db.ts";
import { api } from "./onchain.ts";
import { insertTrades } from "./collect.ts";
import { RateLimiter } from "./http.ts";
import { config } from "./config.ts";
import { classify } from "./tokens.ts";
import { isSampled } from "./sample.ts";
import { DAY, dayStart, isoMinute } from "./days.ts";
import { createHash } from "node:crypto";

/** A per-day pseudo-random order, so whichever part of the sample has been followed so far is a random part. */
const followKey = (wallet: string, day: string) => createHash("sha256").update(`follow|${wallet}|${day}`).digest("hex");

/** This many rows in the 48h window = automated wallet (bot, market maker); excluded and counted apart. */
export const BOT_ROWS = 900;
/** This many $25+ trades on the pool tape in one day already marks a wallet as automated: no need to fetch it. */
export const BOT_TAPE_TRADES = 150;
/** Both bot rules count transactions of at least this size (the tape's own floor), not swap legs. */
export const MIN_BOT_TRADE_USD = 25;

/** Day-D transactions of $25+ in a wallet's trades: the unit both bot rules count. */
export function botTradeCount(swaps: { ts: number; tx: string; usd: number; anomalous?: boolean }[], from: number, to: number): number {
  const txs = new Set<string>();
  for (const s of swaps) if (s.ts >= from && s.ts < to && s.usd >= MIN_BOT_TRADE_USD && !s.anomalous) txs.add(s.tx);
  return txs.size;
}
const followLimiter = new RateLimiter(config.followRpm);

export function tokenMetaMap(db: Db): Map<string, { symbol: string | null; name: string | null; fdvUsd: number | null; isStock: boolean; isStable: boolean; isMajor: boolean }> {
  const m = new Map();
  for (const r of db.prepare("SELECT address, symbol, name, fdv_usd, class FROM tokens").all() as any[])
    m.set(r.address, { symbol: r.symbol, name: r.name, fdvUsd: r.fdv_usd, isStock: r.class === "stock", isStable: r.class === "stable", isMajor: r.class === "major" });
  return m;
}

/** Wallets with BOT_TAPE_TRADES or more $25+ transactions on the pool tape during `day`. */
export function tapeBots(db: Db, day: string): Set<string> {
  const d0 = dayStart(day);
  const rows = db.prepare(`SELECT wallet FROM trades WHERE source='pool' AND ts >= ? AND ts < ? AND usd >= ? AND anomalous=0
    GROUP BY wallet HAVING COUNT(DISTINCT tx) >= ?`).all(d0, d0 + DAY, MIN_BOT_TRADE_USD, BOT_TAPE_TRADES) as any[];
  return new Set(rows.map((r) => r.wallet));
}

export function tapeSellers(db: Db, day: string): Map<string, number> {
  const d0 = dayStart(day);
  const meta = tokenMetaMap(db);
  const rows = db.prepare(`SELECT wallet, from_token, SUM(usd) usd FROM trades
    WHERE source='pool' AND ts >= ? AND ts < ? AND anomalous=0 GROUP BY wallet, from_token`).all(d0, d0 + DAY) as any[];
  const out = new Map<string, number>();
  for (const r of rows) {
    if (classify(r.from_token, meta.get(r.from_token) ?? undefined) !== "longtail") continue;
    out.set(r.wallet, (out.get(r.wallet) ?? 0) + r.usd);
  }
  return out;
}

export async function followWallet(db: Db, wallet: string, day: string, nowS: number): Promise<{ rows: number; pages: number; status: string }> {
  const d0 = dayStart(day);
  const windowEnd = d0 + 2 * DAY;
  const prev = db.prepare("SELECT fetched_until, rows FROM follows WHERE wallet=? AND day=?").get(wallet, day) as any;
  const prevRows = prev?.rows ?? 0; // a top-up continues the count of the first fetch
  const from = prev?.fetched_until ? Math.max(d0, prev.fetched_until - 600) : d0;
  const to = Math.min(windowEnd, nowS - 120); // 'to' may not be later than the server's clock
  let rows = 0, pages = 0, cursor: string | undefined, status = to >= windowEnd ? "done" : "partial";
  let oldest = Infinity, newest = -Infinity;
  do {
    await followLimiter.take();
    const doc = await api.walletTrades(wallet, isoMinute(from), isoMinute(to), cursor);
    rows += doc.data.length;
    pages++;
    insertTrades(db, doc.data, "wallet");
    for (const t of doc.data) { const ts = Date.parse(t.attributes.block_timestamp) / 1000; oldest = Math.min(oldest, ts); newest = Math.max(newest, ts); }
    cursor = doc.meta?.next_cursor ?? undefined;
    if (prevRows + rows >= BOT_ROWS || (cursor && projectedRows(rows, newest - oldest, to - from) >= 2 * BOT_ROWS)) { status = "bot"; break; }
  } while (cursor);
  db.prepare(`INSERT INTO follows (wallet, day, status, rows, pages, fetched_at, fetched_until) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(wallet, day) DO UPDATE SET status=excluded.status, rows=COALESCE(follows.rows,0)+excluded.rows,
      pages=COALESCE(follows.pages,0)+excluded.pages, fetched_at=excluded.fetched_at, fetched_until=excluded.fetched_until`)
    .run(wallet, day, status, rows, pages, nowS, to);
  return { rows, pages, status };
}

/** Shortest stretch of trading a projection may rest on: one busy hour does not make a person a bot. */
export const MIN_PROJECTION_SEC = 3 * 3600;

/**
 * Rows the whole window would hold at the pace seen so far. Full pages covering a few hours of a 48-hour
 * window mark an automated wallet early, saving the remaining pages. Under three hours of trading, no
 * projection is made: the wallet keeps being fetched and only the hard BOT_ROWS cap applies.
 */
export function projectedRows(rows: number, coveredSec: number, windowSec: number): number {
  if (rows < 300 || coveredSec < MIN_PROJECTION_SEC) return rows;
  return (rows * windowSec) / Math.max(coveredSec, 60);
}

export interface FollowPlan { day: string; wallets: string[]; }

/**
 * While a day's 48-hour window is open, partial follow-ups are topped up this often (one cheap incremental
 * page per wallet), so a provisional day's headline can move from a 1-hour to a 6- and 12-hour horizon.
 */
export const TOPUP_EVERY_SEC = 6 * 3600;

/**
 * Which wallets to fetch now for `day`: sampled sellers never fetched (once the day is over), partial
 * ones whose 48h window has since closed, and partial ones last fetched more than TOPUP_EVERY_SEC ago. `force` also fetches during the day (provisional).
 */
export function planFollow(db: Db, day: string, nowS: number, force = false): FollowPlan {
  const d0 = dayStart(day);
  if (!force && nowS < d0 + DAY + 1800) return { day, wallets: [] };
  const sellers = tapeSellers(db, day);
  const done = new Map<string, any>();
  for (const r of db.prepare("SELECT wallet, status, fetched_until FROM follows WHERE day=?").all(day) as any[]) done.set(r.wallet, r);
  const bots = tapeBots(db, day);
  const wallets: string[] = [];
  for (const [w, usd] of sellers) {
    if (!isSampled(w, day, usd) || bots.has(w)) continue;
    const f = done.get(w);
    if (!f) wallets.push(w);
    else if (f.status === "partial" && (nowS >= d0 + 2 * DAY + 600 || nowS - (f.fetched_until ?? 0) >= TOPUP_EVERY_SEC)) wallets.push(w);
  }
  // Not fetched yet first, then top-ups; each in a pseudo-random order rather than by address.
  const fresh = wallets.filter((w) => !done.has(w)), topUps = wallets.filter((w) => done.has(w));
  const byKey = (a: string, b: string) => followKey(a, day).localeCompare(followKey(b, day));
  return { day, wallets: [...fresh.sort(byKey), ...topUps.sort(byKey)] };
}

export async function runFollow(db: Db, days: string[], log: (s: string) => void, force = false, max = Infinity): Promise<number> {
  let calls = 0, n = 0;
  for (const day of days) {
    const plan = planFollow(db, day, Math.floor(Date.now() / 1000), force);
    if (!plan.wallets.length) continue;
    log(`follow ${day}: ${plan.wallets.length} wallets to fetch`);
    const queue = plan.wallets.slice(0, Math.max(0, max - n));
    const workers = Array.from({ length: 4 }, async () => {
      for (let w = queue.shift(); w; w = queue.shift()) {
        try {
          const r = await followWallet(db, w, day, Math.floor(Date.now() / 1000));
          calls += r.pages;
          n++;
          if (n % 200 === 0) log(`follow ${day}: ${n} wallets, ${calls} calls`);
        } catch (e) {
          log(`follow error ${w.slice(0, 6)}: ${(e as Error).message.slice(0, 160)}`);
        }
      }
    });
    await Promise.all(workers);
  }
  return calls;
}
