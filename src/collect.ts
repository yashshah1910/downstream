// The collector. One "cycle" refreshes the pool universe when stale and polls the pools that are due.
// Pool polling is adaptive: a pool whose last 300 trades spanned T seconds is polled again within ~0.6·T,
// so busy pools are polled often and quiet ones rarely, and the tape has few gaps.
import type { Db } from "./db.ts";
import { api, type Doc, type Resource, type TradeAttrs } from "./onchain.ts";
import { config, hasProKey } from "./config.ts";
import { QUOTE, LST, MAJOR } from "./tokens.ts";
import { RateLimiter } from "./http.ts";

const tapeLimiter = new RateLimiter(config.tapeRpm);

const now = () => Math.floor(Date.now() / 1000);
const UNIVERSE_TTL = 30 * 60;
const PAGE = 300; // pool trades endpoint returns at most 300 trades

export function upsertPoolsFromDoc(db: Db, doc: Doc<any>, ts = now()): number {
  const tokens = new Map<string, any>();
  for (const inc of doc.included ?? []) if (inc.type === "token") tokens.set(inc.id, inc.attributes);
  const upPool = db.prepare(`
    INSERT INTO pools (address, name, dex, base_token, quote_token, reserve_usd, vol24_usd, fdv_usd, created_at, first_seen, last_seen)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(address) DO UPDATE SET name=excluded.name, reserve_usd=excluded.reserve_usd,
      vol24_usd=excluded.vol24_usd, fdv_usd=excluded.fdv_usd, last_seen=excluded.last_seen`);
  const upTok = db.prepare(`
    INSERT INTO tokens (address, symbol, name, fdv_usd, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(address) DO UPDATE SET symbol=excluded.symbol, name=excluded.name,
      fdv_usd=COALESCE(excluded.fdv_usd, tokens.fdv_usd)`);
  let n = 0;
  for (const p of doc.data) {
    const a = p.attributes;
    const baseId = p.relationships?.base_token?.data?.id ?? "";
    const quoteId = p.relationships?.quote_token?.data?.id ?? "";
    const dex = p.relationships?.dex?.data?.id ?? null;
    const base = baseId.replace(/^solana_/, "");
    const quote = quoteId.replace(/^solana_/, "");
    if (!base || !quote) continue;
    const fdv = num(a.fdv_usd);
    upPool.run(a.address, a.name, dex, base, quote, num(a.reserve_in_usd), num(a.volume_usd?.h24), fdv,
      a.pool_created_at ? Math.floor(Date.parse(a.pool_created_at) / 1000) : null, ts, ts);
    for (const [id, addr, isBase] of [[baseId, base, true], [quoteId, quote, false]] as const) {
      const t = tokens.get(id);
      if (t) upTok.run(addr, t.symbol ?? null, t.name ?? null, isBase ? fdv : null, ts);
    }
    n++;
  }
  return n;
}

const num = (v: unknown): number | null => {
  const x = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(x) ? x : null;
};

/** Mints CoinGecko lists as stablecoins (beyond the built-in money list): CASH, EURC and the like. */
export function stableMints(db: Db): Set<string> {
  return new Set((db.prepare("SELECT address FROM tokens WHERE class='stable'").all() as any[]).map((r) => r.address));
}

/** A pool is worth polling only if at least one side is a destination (not just money moving between quotes). */
export function isInteresting(base: string, quote: string, stable: Set<string> = new Set()): boolean {
  const boring = (a: string) => Boolean(QUOTE[a] || LST[a] || stable.has(a));
  if (boring(base) && boring(quote)) return false;
  if ((MAJOR[base] && boring(quote)) || (MAJOR[quote] && boring(base))) return true; // majors are destinations too
  return true;
}

export async function refreshUniverse(db: Db, log: (s: string) => void): Promise<void> {
  const ts = now();
  const pages = Math.ceil(config.universeSize / 20);
  let n = 0;
  for (let page = 1; page <= pages; page++) n += upsertPoolsFromDoc(db, await api.topPools(page), ts);
  for (let page = 1; page <= 2; page++) n += upsertPoolsFromDoc(db, await api.trendingPools(page), ts);
  log(`universe: ${n} pools listed`);
}

export function insertTrades(db: Db, data: Resource<TradeAttrs>[], source: string, poolFallback = ""): number {
  // A trade first seen in a wallet follow-up and later on the pool tape becomes a tape trade:
  // the tape is the sampling frame, so membership in it must not depend on fetch order.
  const ins = db.prepare(`INSERT INTO trades
    (id, source, pool, dex, ts, block, tx, wallet, kind, from_token, to_token, from_amt, to_amt, usd, anomalous)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET source='pool' WHERE excluded.source='pool' AND trades.source<>'pool'`);
  let inserted = 0;
  db.exec("BEGIN");
  try {
    for (const t of data) {
      const a = t.attributes;
      const r = ins.run(t.id, source, a.pool_address ?? poolFallback, a.pool_dex ?? null,
        Math.floor(Date.parse(a.block_timestamp) / 1000), a.block_number ?? null, a.tx_hash, a.tx_from_address, a.kind,
        a.from_token_address, a.to_token_address, num(a.from_token_amount), num(a.to_token_amount),
        num(a.volume_in_usd) ?? 0, a.is_anomalous ? 1 : 0);
      inserted += Number(r.changes);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  return inserted;
}

/** Next poll delay from how much time the last page of trades covered. */
export function nextDelay(count: number, spanSec: number, inserted: number): number {
  if (count < PAGE) return Math.min(15 * 60, Math.max(4 * 60, spanSec * 0.6 || 10 * 60)); // full window fits: poll lazily
  const base = Math.max(45, Math.min(10 * 60, spanSec * 0.6));
  return inserted >= count ? Math.max(45, base / 2) : base; // all new = we may have missed some; hurry up
}

/** Seconds between range polls of one pool. The range endpoint has no gaps, so this only sets freshness. */
export const RANGE_EVERY = 15 * 60;
const MAX_RANGE_PAGES = 150;

/**
 * Fetch every trade (>= MIN_TRADE_USD) of one pool in [from, until) with the trades/range endpoint,
 * paging with the cursor up to maxPages. Rows outside the window are dropped (the endpoint works in
 * whole minutes). `complete` is false when the page cap stopped it with a cursor still pending.
 */
export async function fetchRange(db: Db, pool: { address: string; dex: string | null }, limiter: RateLimiter,
  from: number, until: number, maxPages = MAX_RANGE_PAGES): Promise<{ inserted: number; rows: number; complete: boolean; until: number }> {
  // The endpoint takes whole minutes and stops at the start of the `to` minute, so the window is read up to
  // that minute and the caller resumes from it; a window ending mid-minute would silently lose the remainder.
  until = Math.floor(until / 60) * 60;
  let inserted = 0, rows = 0, pages = 0, cursor: string | undefined;
  if (until <= from) return { inserted, rows, complete: true, until: from };
  do {
    await limiter.take();
    const doc = await api.poolTradesRange(pool.address, isoMin(from), isoMin(until), config.minTradeUsd, cursor);
    const page = doc.data
      .filter((t) => { const ts = Date.parse(t.attributes.block_timestamp) / 1000; return ts >= from && ts < until; })
      .map((t) => ({ ...t, attributes: { ...t.attributes, pool_dex: t.attributes.pool_dex ?? pool.dex ?? undefined } }));
    rows += page.length;
    inserted += insertTrades(db, page, "pool", pool.address);
    cursor = doc.meta?.next_cursor ?? undefined;
  } while (cursor && ++pages < maxPages);
  return { inserted, rows, complete: !cursor, until };
}

/**
 * Fetch [start, end) one UTC hour at a time, so a busy pool cannot exhaust the page cap and silently lose
 * part of the window. An hour that still hits the cap, or fails, is recorded in tape_gaps (rows = -1 for a
 * failure) and reported in the snapshot; a later complete fetch clears it.
 */
export async function fetchHours(db: Db, pool: { address: string; dex: string | null }, limiter: RateLimiter,
  start: number, end: number, log?: (s: string) => void): Promise<{ inserted: number; gaps: number }> {
  const H = 3600;
  const gap = db.prepare("INSERT OR REPLACE INTO tape_gaps (pool, from_ts, to_ts, rows, recorded_at) VALUES (?, ?, ?, ?, ?)");
  // A complete fetch clears every gap inside its window, including ones recorded from a mid-hour start.
  const clear = db.prepare("DELETE FROM tape_gaps WHERE pool=? AND from_ts>=? AND to_ts<=?");
  const verified = db.prepare("INSERT OR IGNORE INTO tape_verified (pool, from_ts) VALUES (?, ?)");
  let inserted = 0, gaps = 0;
  for (let h = start; h < end; h = Math.floor(h / H) * H + H) {
    const until = Math.min(Math.floor(h / H) * H + H, end);
    try {
      const r = await fetchRange(db, pool, limiter, h, until, 200);
      inserted += r.inserted;
      if (r.complete) { clear.run(pool.address, h, r.until); if (h % H === 0 && r.until - h >= H) verified.run(pool.address, h); }
      else { gap.run(pool.address, h, until, r.rows, now()); gaps++; }
    } catch (e) {
      gap.run(pool.address, h, until, -1, now()); gaps++;
      log?.(`tape ${pool.address.slice(0, 6)} ${new Date(h * 1000).toISOString().slice(0, 16)}: ${(e as Error).message.slice(0, 120)}`);
    }
  }
  return { inserted, gaps };
}

/** How far before first sight a new pool's tape is fetched: back to its creation, at most this long. */
export const NEW_POOL_BACKLOG = 6 * 3600;

/**
 * Pro mode: fetch every trade in the pool since the last poll. On the first poll of a pool created shortly
 * before the universe listed it, the hours since its creation are fetched first, so a launch's opening
 * trades are not lost to listing delay. If the page cap is hit, range_to does not advance and the next poll resumes.
 */
export async function pollPoolRange(db: Db, pool: { address: string; dex: string | null; range_to: number | null; first_seen: number; created_at?: number | null },
  limiter: RateLimiter, untilTs = now() - 90, log?: (s: string) => void): Promise<number> {
  const sight = pool.first_seen - 15 * 60;
  let backlog = 0;
  if (pool.range_to == null && pool.created_at && pool.created_at < sight && pool.created_at > sight - NEW_POOL_BACKLOG)
    backlog = (await fetchHours(db, pool, limiter, pool.created_at, sight, log)).inserted;
  let from = Math.max(pool.range_to ?? sight, untilTs - 2 * 86400);
  if (untilTs - from < 60) return backlog;
  // Far behind (a restart, an outage, a burst): catch up hour by hour, so the page cap cannot pin the pool to
  // the same window forever. Hours that still hit the cap are recorded in tape_gaps and repaired by settleDay.
  let caught = 0;
  const lastHour = Math.floor(untilTs / 3600) * 3600;
  if (lastHour - from > 2 * 3600) { caught = (await fetchHours(db, pool, limiter, from, lastHour, log)).inserted; from = lastHour; }
  const r = await fetchRange(db, pool, limiter, from, untilTs);
  const ts = now();
  db.prepare(`UPDATE pools SET last_polled=?, polls=polls+1, due_at=?, range_to=?, saturated=saturated+? WHERE address=?`)
    .run(ts, ts + RANGE_EVERY, r.complete ? r.until : from, r.complete ? 0 : 1, pool.address);
  return backlog + caught + r.inserted;
}
const isoMin = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 16);

export async function pollPool(db: Db, pool: { address: string; dex: string | null }): Promise<number> {
  const doc = await api.poolTrades(pool.address, config.minTradeUsd);
  const rows = doc.data.map((t) => ({ ...t, attributes: { ...t.attributes, pool_dex: t.attributes.pool_dex ?? pool.dex ?? undefined } }));
  const inserted = insertTrades(db, rows, "pool", pool.address);
  const times = rows.map((t) => Date.parse(t.attributes.block_timestamp) / 1000);
  const span = times.length ? Math.max(...times) - Math.min(...times) : 0;
  const ts = now();
  db.prepare(`UPDATE pools SET last_polled=?, polls=polls+1, due_at=?, last_trade_ts=COALESCE(?, last_trade_ts),
      saturated=saturated+? WHERE address=?`)
    .run(ts, ts + Math.round(nextDelay(rows.length, span, inserted)), times.length ? Math.max(...times) : null,
      rows.length >= PAGE && inserted >= rows.length && rows.length > 0 ? 1 : 0, pool.address);
  return inserted;
}

export interface CycleResult { polled: number; inserted: number; errors: number; }

/** Poll due pools for up to `budgetSec` seconds. */
export async function cycle(db: Db, budgetSec: number, log: (s: string) => void): Promise<CycleResult> {
  const started = now();
  const lastUniverse = (db.prepare("SELECT MAX(last_seen) m FROM pools").get() as any)?.m ?? 0;
  if (started - lastUniverse > UNIVERSE_TTL) {
    try { await refreshUniverse(db, log); } catch (e) { log(`universe refresh failed: ${(e as Error).message}`); }
  }
  const res: CycleResult = { polled: 0, inserted: 0, errors: 0 };
  const cutoff = started - 2 * UNIVERSE_TTL; // drop pools that fell out of the listings
  const stable = stableMints(db);
  const concurrency = 1; // keyless: bounded by gtLimiter; pro: bounded by tapeLimiter (budget, not speed)
  while (now() - started < budgetSec) {
    const due = db.prepare(`SELECT address, dex, base_token, quote_token, range_to, first_seen, created_at FROM pools
      WHERE last_seen >= ? AND due_at <= ? ORDER BY due_at ASC, vol24_usd DESC LIMIT ?`).all(cutoff, now(), concurrency * 4) as any[];
    const batch = due.filter((p) => isInteresting(p.base_token, p.quote_token, stable)).slice(0, concurrency);
    // pools that are not interesting get pushed far out so they stop surfacing
    for (const p of due) if (!isInteresting(p.base_token, p.quote_token, stable))
      db.prepare("UPDATE pools SET due_at=? WHERE address=?").run(now() + 86400, p.address);
    if (!batch.length) break;
    const results = await Promise.allSettled(batch.map((p) => (hasProKey() ? pollPoolRange(db, p, tapeLimiter, undefined, log) : pollPool(db, p)).catch((e) => {
      db.prepare("UPDATE pools SET due_at=? WHERE address=?").run(now() + 300, p.address); // back off this pool
      throw e;
    })));
    for (const r of results) {
      res.polled++;
      if (r.status === "fulfilled") res.inserted += r.value;
      else { res.errors++; log(`poll error: ${(r.reason as Error).message.slice(0, 160)}`); }
    }
  }
  return res;
}

/**
 * Backfill one past UTC day for the pools in the current universe (Pro key), one hour at a time so a
 * busy pool cannot exhaust the page cap and silently lose part of the day. An hour that still hits the
 * cap is recorded in tape_gaps (and reported in the snapshot); a later complete fetch clears it.
 * Hours before the pool existed, or already covered by live polling, are skipped. Pools named in `only`
 * are fetched for the whole day even if they have since left the universe (to repair a day's capped pools or holes).
 * Note the cohort is today's pools, so tokens that died before today are missing: backfilled days are labelled.
 */
export async function backfillDay(db: Db, day: string, log: (s: string) => void, only?: Set<string>): Promise<number> {
  const H = 3600, d0 = Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000);
  const pools = (db.prepare(`SELECT address, dex, base_token, quote_token, first_seen, created_at FROM pools
    WHERE last_seen >= ? AND (created_at IS NULL OR created_at < ?)`).all(only ? 0 : now() - 2 * UNIVERSE_TTL, d0 + 86400) as any[])
    .filter(((stable) => (p: any) => isInteresting(p.base_token, p.quote_token, stable) && (!only || only.has(p.address)))(stableMints(db)));
  const limiter = new RateLimiter(config.followRpm);
  let total = 0, gaps = 0, i = 0;
  for (const p of pools) {
    const start = Math.max(d0, Math.floor((p.created_at ?? d0) / H) * H);
    // A named pool is being repaired: fetch its whole day, live-polled hours included (duplicates are ignored).
    const end = Math.min(d0 + 86400, now() - 90, only ? Infinity : Math.ceil((p.first_seen - 15 * 60) / H) * H);
    const r = await fetchHours(db, p, limiter, start, end, (s) => log(`backfill ${day} ${s}`));
    total += r.inserted; gaps += r.gaps;
    if (++i % 20 === 0) log(`backfill ${day}: ${i}/${pools.length} pools, ${total} trades, ${gaps} capped hours`);
  }
  db.prepare("INSERT INTO runs (kind, started, finished, calls, inserted, note) VALUES ('backfill', ?, ?, NULL, ?, ?)")
    .run(now(), now(), total, only ? `${day} (${only.size} pools)` : day);
  if (gaps) log(`backfill ${day}: ${gaps} pool-hours still hit the page cap; recorded in tape_gaps`);
  return total;
}

/**
 * The pools that make up a day's frame: in the busiest-pools listings over a span (first seen to last seen) that
 * overlaps the day, or with tape trades that day. A pool that left the listings and came back counts for the gap too.
 */
export function dayPools(db: Db, day: string): { address: string; dex: string | null; created_at: number | null }[] {
  const d0 = Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000);
  return (db.prepare(`SELECT address, dex, base_token, quote_token, created_at FROM pools
      WHERE (first_seen < ? AND last_seen >= ?) OR address IN (SELECT DISTINCT pool FROM trades WHERE source='pool' AND ts >= ? AND ts < ?)`)
    .all(d0 + 86400, d0, d0, d0 + 86400) as any[]).filter(((stable) => (p: any) => isInteresting(p.base_token, p.quote_token, stable))(stableMints(db)));
}

/** Pool-hours of a day's frame (from each pool's creation hour) and which of them a fetch has read to the end. */
export function dayHours(db: Db, day: string): { pool: { address: string; dex: string | null }; hour: number; verified: boolean }[] {
  const H = 3600, d0 = Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000);
  const end = Math.min(d0 + 86400, Math.floor((now() - 90) / H) * H);
  const done = new Set((db.prepare("SELECT pool, from_ts FROM tape_verified WHERE from_ts >= ? AND from_ts < ?").all(d0, d0 + 86400) as any[])
    .map((r) => `${r.pool}|${r.from_ts}`));
  const out: { pool: { address: string; dex: string | null }; hour: number; verified: boolean }[] = [];
  for (const p of dayPools(db, day))
    for (let h = Math.max(d0, Math.floor((p.created_at ?? d0) / H) * H); h < end; h += H)
      out.push({ pool: p, hour: h, verified: done.has(`${p.address}|${h}`) });
  return out;
}

/**
 * Settle a day's tape: read every pool-hour of the day's frame that no fetch has read to the end yet, hour by
 * hour. Live polling can miss trades (a restart, a stalled pool, a pool listed late); settling makes the final
 * tape independent of how the live polls went, and `tape_verified` then proves which hours are complete.
 */
export async function settleDay(db: Db, day: string, log: (s: string) => void, limiter = new RateLimiter(config.followRpm)): Promise<{ hours: number; inserted: number; gaps: number }> {
  const todo = dayHours(db, day).filter((x) => !x.verified);
  const byPool = new Map<string, { pool: { address: string; dex: string | null }; hours: number[] }>();
  for (const x of todo) { const e = byPool.get(x.pool.address) ?? { pool: x.pool, hours: [] }; e.hours.push(x.hour); byPool.set(x.pool.address, e); }
  let inserted = 0, gaps = 0, i = 0;
  for (const { pool, hours } of byPool.values()) {
    // Contiguous runs of unread hours, one fetchHours call each.
    for (let a = 0; a < hours.length;) {
      let b = a; while (b + 1 < hours.length && hours[b + 1] === hours[b] + 3600) b++;
      const r = await fetchHours(db, pool, limiter, hours[a], hours[b] + 3600, (s) => log(`settle ${day} ${s}`));
      inserted += r.inserted; gaps += r.gaps; a = b + 1;
    }
    if (++i % 25 === 0) log(`settle ${day}: ${i}/${byPool.size} pools, ${inserted} trades added`);
  }
  if (todo.length) log(`settle ${day}: ${todo.length} pool-hours read, ${inserted} trades added, ${gaps} still capped or failed`);
  return { hours: todo.length, inserted, gaps };
}
