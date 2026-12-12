import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { api } from "../src/onchain.ts";
import { dayHours, fetchHours, fetchRange, isInteresting, pollPoolRange, settleDay } from "../src/collect.ts";
import { RateLimiter } from "../src/http.ts";

const H = 3600, T0 = 1_796_860_800; // 10 Dec 2026 00:00 UTC
const iso = (ts: number) => new Date(ts * 1000).toISOString();
const sec = (m: string) => Date.parse(`${m}:00Z`) / 1000;

/** A fake range endpoint: one trade per 10 minutes; hours in `capped` always return a cursor, hours in `failing` throw. */
function stub(capped: number[] = [], failing: number[] = []) {
  const calls: string[] = [];
  (api as any).poolTradesRange = async (pool: string, from: string, to: string, _min: number, cursor?: string) => {
    const a = sec(from), b = sec(to);
    calls.push(`${iso(a).slice(11, 16)}-${cursor ?? ""}`);
    if (failing.includes(a)) throw new Error("HTTP 500");
    const data = [];
    for (let ts = Math.ceil(a / 600) * 600; ts < b; ts += 600) data.push({ id: `${pool}-${ts}`, type: "trade", attributes: {
      block_timestamp: iso(ts), tx_hash: `tx${ts}`, tx_from_address: "w", kind: "sell", from_token_address: "M", to_token_address: "S",
      from_token_amount: "1", to_token_amount: "1", volume_in_usd: "50", pool_address: pool } });
    return { data, meta: capped.includes(a) ? { next_cursor: `c${(Number(cursor?.slice(1)) || 0) + 1}` } : {} };
  };
  return calls;
}

test("fetchHours records capped and failed hours in tape_gaps and clears them once complete", async () => {
  const db = openDb(":memory:");
  const lim = new RateLimiter(600_000);
  stub([T0 + H], [T0 + 2 * H]);
  const r = await fetchHours(db, { address: "P", dex: null }, lim, T0, T0 + 3 * H);
  assert.equal(r.gaps, 2);
  const gaps = db.prepare("SELECT from_ts, rows FROM tape_gaps ORDER BY from_ts").all() as any[];
  assert.deepEqual(gaps.map((g) => [g.from_ts - T0, g.rows < 0 ? "failed" : "capped"]), [[H, "capped"], [2 * H, "failed"]]);
  stub();
  await fetchHours(db, { address: "P", dex: null }, lim, T0, T0 + 3 * H);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM tape_gaps").get() as any).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM trades WHERE pool='P'").get() as any).n, 18);
});

test("a whole-hour repair clears a gap recorded from a mid-hour start", async () => {
  const db = openDb(":memory:");
  const lim = new RateLimiter(600_000);
  stub([], [T0 + 25 * 60]); // a backlog fetch that began 25 minutes into the hour failed
  await fetchHours(db, { address: "P", dex: null }, lim, T0 + 25 * 60, T0 + H);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM tape_gaps").get() as any).n, 1);
  stub();
  await fetchHours(db, { address: "P", dex: null }, lim, T0, T0 + H);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM tape_gaps").get() as any).n, 0);
});

test("a new pool's first poll fetches the hours since its creation, not just since first sight", async () => {
  const db = openDb(":memory:");
  const calls = stub();
  const created = T0 + 10 * 60, seen = T0 + 2 * H + 15 * 60 + 15 * 60; // listed two and a half hours after launch
  await pollPoolRange(db, { address: "N", dex: null, range_to: null, first_seen: seen, created_at: created }, new RateLimiter(600_000), T0 + 3 * H);
  const first = (db.prepare("SELECT MIN(ts) m FROM trades WHERE pool='N'").get() as any).m;
  assert.ok(first - created < 600, `tape starts ${first - created}s after creation`);
  assert.ok(calls.length >= 3, "backlog fetched hour by hour");
  // An old pool (created long before it was listed) keeps the old behaviour: from first sight.
  const db2 = openDb(":memory:");
  stub();
  await pollPoolRange(db2, { address: "O", dex: null, range_to: null, first_seen: seen, created_at: T0 - 3 * 86400 }, new RateLimiter(600_000), T0 + 3 * H);
  assert.ok((db2.prepare("SELECT MIN(ts) m FROM trades WHERE pool='O'").get() as any).m >= seen - 15 * 60);
});

test("tapeHoles flags a busy pool's late start and long pause, not a quiet pool's, and not a lull a full fetch confirmed", async () => {
  const { tapeHoles } = await import("../src/build.ts");
  const db = openDb(":memory:");
  const ins = db.prepare("INSERT INTO trades (id, source, pool, ts, tx, wallet, kind, from_token, to_token, usd) VALUES (?, 'pool', ?, ?, ?, 'w', 'sell', 'M', 'S', 50)");
  const add = (pool: string, from: number, to: number, every: number) => { for (let t = from; t < to; t += every) ins.run(`${pool}${t}`, pool, t, `${pool}${t}`); };
  db.prepare("INSERT INTO pools (address, created_at) VALUES ('BUSY', ?), ('QUIET', ?), ('LATE', ?)").run(T0 - 86400, T0 - 86400, T0 + H);
  add("BUSY", T0, T0 + 5 * H, 10); add("BUSY", T0 + 6 * H, T0 + 24 * H, 10); // an hour's pause at 05:00
  add("QUIET", T0, T0 + 5 * H, 600); add("QUIET", T0 + 8 * H, T0 + 24 * H, 600); // 10 trades an hour: pauses are normal
  add("LATE", T0 + 2 * H, T0 + 24 * H, 10); // launched 01:00, tape from 02:00
  const day = new Date(T0 * 1000).toISOString().slice(0, 10);
  const holes = tapeHoles(db, day).map((h) => `${h.pool} ${h.kind} ${Math.round((h.from - T0) / H)}`);
  assert.deepEqual(holes.sort(), ["BUSY gap 5", "LATE late 1"]);
  db.prepare("INSERT INTO tape_verified (pool, from_ts) VALUES ('BUSY', ?), ('BUSY', ?)").run(T0 + 4 * H, T0 + 5 * H);
  assert.deepEqual(tapeHoles(db, day).map((h) => h.pool), ["LATE"]);
});

test("a window ending mid-minute is read to the start of that minute, and polling resumes there", async () => {
  const db = openDb(":memory:");
  const lim = new RateLimiter(600_000);
  stub();
  const r = await fetchRange(db, { address: "P", dex: null }, lim, T0, T0 + 1250); // ends 20m50s in
  assert.equal(r.until, T0 + 1200, "stops at 20:00, not 20:50");
  assert.equal(r.complete, true);
});

test("a pool far behind catches up hour by hour instead of re-reading the same capped window", async () => {
  const db = openDb(":memory:");
  const calls = stub([T0 + H]); // one busy hour that always hits the cap
  db.prepare("INSERT INTO pools (address, dex, first_seen, last_seen, range_to) VALUES ('P', NULL, ?, ?, ?)").run(T0, T0, T0);
  const pool = db.prepare("SELECT * FROM pools WHERE address='P'").get() as any;
  await pollPoolRange(db, pool, new RateLimiter(600_000), T0 + 5 * H + 600);
  const after = db.prepare("SELECT range_to FROM pools WHERE address='P'").get() as any;
  assert.equal(after.range_to, T0 + 5 * H + 600, "range_to reaches the poll's end");
  assert.deepEqual((db.prepare("SELECT from_ts FROM tape_gaps").all() as any[]).map((g) => g.from_ts - T0), [H], "the capped hour is recorded");
  assert.ok(calls.length < 300, "no endless re-reads");
});

test("settleDay reads only the pool-hours not yet read to the end", async () => {
  const db = openDb(":memory:");
  const day = "2026-12-10";
  db.prepare("INSERT INTO pools (address, dex, base_token, quote_token, first_seen, last_seen, created_at) VALUES ('P', NULL, 'MEME', 'So11111111111111111111111111111111111111112', ?, ?, ?)").run(T0 + 2 * H, T0 + 20 * H, T0 + 3 * H + 5);
  for (let h = 3; h < 24; h++) if (h !== 7 && h !== 22) db.prepare("INSERT INTO tape_verified (pool, from_ts) VALUES ('P', ?)").run(T0 + h * H);
  assert.equal(dayHours(db, day).length, 21, "from the pool's creation hour (03:00) to the day's end");
  const calls = stub();
  const r = await settleDay(db, day, () => {});
  assert.equal(r.hours, 2);
  assert.deepEqual(calls, ["07:00-", "22:00-"], "one call per unread hour, nothing else");
  assert.equal(dayHours(db, day).filter((x) => !x.verified).length, 0);
});

test("pools of two stablecoins are not polled, even when only CoinGecko's list marks one as stable", () => {
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  assert.equal(isInteresting("EURCmint", USDC), true);
  assert.equal(isInteresting("EURCmint", USDC, new Set(["EURCmint"])), false);
  assert.equal(isInteresting("MEMEpump", USDC, new Set(["EURCmint"])), true);
});
