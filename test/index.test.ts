import { test } from "node:test";
import assert from "node:assert/strict";
import { computeDayIndex, roundTripPnl, type WalletInput } from "../src/index.ts";
import type { Swap } from "../src/attribution.ts";
import { weightedMedian, bootstrapRatio, bootstrapRatioDiff } from "../src/stats.ts";
import { isSampled, inclusionP, stratumOf, unitHash } from "../src/sample.ts";

const SOL = "So11111111111111111111111111111111111111112";
const JUP = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const D0 = 1_796_860_800; // 2026-12-10T00:00:00Z
const H = 3600;
let n = 0;
const sw = (ts: number, from: string, to: string, usd: number, extra: Partial<Swap> = {}): Swap =>
  ({ id: `i${++n}`, ts: D0 + ts, tx: `t${n}`, from, to, usd, dex: "pumpswap", ...extra });
const meta = (a: string) => (a === "STOCKx" ? { name: "Stock xStock" } : undefined);
const wallet = (w: string, weight: number, swaps: Swap[]): WalletInput => ({ wallet: w, weight, stratum: 0, observedUntil: D0 + 3 * 86400, swaps });
const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("rates are USD-weighted by 1/p and split by destination class", () => {
  const ws = [
    // weight 1: $100 exit, $50 into another memecoin, $20 into JUP
    wallet("w1", 1, [sw(0, "MEME1", SOL, 100), sw(600, SOL, "MEME2", 50), sw(1200, SOL, JUP, 20)]),
    // weight 3 (sampled at p=1/3): $100 exit, $100 into a tokenized stock
    wallet("w2", 3, [sw(0, "MEME1", SOL, 100), sw(H, SOL, "STOCKx", 100)]),
  ];
  const r = computeDayIndex(ws, { dayStart: D0, meta, bootstrap: 0 });
  // exits: 100*1 + 100*3 = 400. longtail 50, major 20, stock 300
  close(r.coverage.exitUsdWeighted, 400);
  close(r.rates.byClass.longtail, 50 / 400);
  close(r.rates.byClass.major, 20 / 400);
  close(r.rates.byClass.stock, 300 / 400);
  close(r.rates.redeployed, 370 / 400);
  close(r.rates.retention, 50 / 400);
  close(r.stocks.share, 300 / 400);
  assert.equal(r.magnets.length, 0, "one wallet per destination is an anecdote, not a magnet");
});

test("magnets, feeders and pairs need at least three distinct wallets", () => {
  const buyer = (w: string) => wallet(w, 1, [sw(0, "MEME1", SOL, 100), sw(60, SOL, "MEME2", 80)]);
  const two = computeDayIndex([buyer("a"), buyer("b")], { dayStart: D0, meta, bootstrap: 0 });
  assert.equal(two.magnets.length + two.pairs.length + two.feeders.length, 0);
  const three = computeDayIndex([buyer("a"), buyer("b"), buyer("c")], { dayStart: D0, meta, bootstrap: 0 });
  assert.deepEqual([three.magnets[0].token, three.magnets[0].wallets], ["MEME2", 3]);
  assert.equal(three.pairs[0].wallets, 3);
  assert.equal(three.feeders[0].token, "MEME1");
});

test("a sale split across two pools is priced on all of its legs", () => {
  // bought 1000 A for $100; sold all 1000 in one transaction through two pools for $100 in total: breakeven
  const swaps = [
    sw(0, SOL, "A", 100, { toAmt: 1000 }),
    { id: "leg1", ts: D0 + 600, tx: "split", from: "A", to: SOL, usd: 60, fromAmt: 600, dex: "pumpswap" },
    { id: "leg2", ts: D0 + 600, tx: "split", from: "A", to: SOL, usd: 40, fromAmt: 400, dex: "raydium" },
  ];
  const r = computeDayIndex([wallet("w", 1, swaps)], { dayStart: D0, meta, bootstrap: 0 });
  const [win, loss, before] = r.winnersLosers;
  assert.equal(win.lots, 0, "breakeven is not a profit");
  assert.equal(loss.lots, 1);
  assert.equal(before.lots, 0);
});

test("only exits of long-tail tokens made during the day count", () => {
  const ws = [wallet("w", 1, [
    sw(-H, "MEME1", SOL, 999), // the day before
    sw(0, JUP, SOL, 500), // a major, not long tail
    sw(10, "MEME1", SOL, 100),
    sw(86400 + 10, "MEME3", SOL, 777), // next day: its own index
    sw(20, SOL, "MEME2", 100),
  ])];
  const r = computeDayIndex(ws, { dayStart: D0, meta, bootstrap: 0 });
  assert.equal(r.coverage.exits, 1);
  close(r.coverage.exitUsdWeighted, 100);
});

test("rebuying the same token counts toward retention but is not a magnet", () => {
  const ws = [wallet("w", 1, [sw(0, "MEME1", SOL, 100), sw(60, SOL, "MEME1", 100)])];
  const r = computeDayIndex(ws, { dayStart: D0, meta, bootstrap: 0 });
  close(r.rates.byClass.same, 1);
  close(r.rates.retention, 1);
  assert.equal(r.magnets.length, 0);
});

test("lag buckets are cumulative and reload is the first long-tail redeployment", () => {
  const ws = [wallet("w", 1, [sw(0, "A", SOL, 100), sw(120, SOL, JUP, 25), sw(2 * H, SOL, "B", 25), sw(10 * H, SOL, "C", 50)])];
  const r = computeDayIndex(ws, { dayStart: D0, meta, bootstrap: 0 });
  const by = Object.fromEntries(r.rates.byLag.map((l) => [l.within, l.redeployed]));
  close(by["5m"], 0.25);
  close(by["1h"], 0.25);
  close(by["6h"], 0.5);
  close(by["24h"], 1);
  assert.equal(r.reload.medianMinutes, 120); // JUP at 2m is a major, so the first long-tail buy is B at 2h
});

test("window completeness reflects how much of each exit's 24h follow-up was observed", () => {
  const w = wallet("w", 1, [sw(0, "A", SOL, 100), sw(20 * H, "B", SOL, 300)]);
  w.observedUntil = D0 + 30 * H; // A's window (to 24h) is complete, B's (to 44h) is not
  const r = computeDayIndex([w], { dayStart: D0, meta, bootstrap: 0 });
  close(r.coverage.windowComplete, 0.25);
});

test("launchpad matrix rows sum to each launchpad's exits", () => {
  const ws = [wallet("w", 1, [sw(0, "Apump", SOL, 100, { dex: "pump-fun" }), sw(60, SOL, "Bbonk", 40, { dex: "letsbonk-fun" })])];
  const r = computeDayIndex(ws, { dayStart: D0, meta, bootstrap: 0 });
  const i = r.launchpads.rows.indexOf("pump.fun");
  assert.ok(i >= 0);
  close(r.launchpads.usd[i].reduce((a, b) => a + b, 0), 100);
  close(r.launchpads.usd[i][r.launchpads.cols.indexOf("bonk.fun")], 40);
  close(r.launchpads.usd[i][r.launchpads.cols.indexOf("Not redeployed")], 60);
});

test("round-trip PnL uses average cost of buys seen before the exit", () => {
  const swaps = [sw(0, SOL, "A", 100, { toAmt: 1000 }), sw(60, SOL, "A", 100, { toAmt: 500 }), sw(120, "A", SOL, 120, { fromAmt: 750 })];
  // avg cost = 200/1500 per unit; 750 units cost 100; proceeds 120 -> +20
  close(roundTripPnl(swaps, "A", D0 + 120, 120, 750)!, 20);
  // selling more than was seen bought means the position predates the window: unknown
  assert.equal(roundTripPnl(swaps, "A", D0 + 120, 300, 2000), null);
});

test("weighted median and bootstrap interval", () => {
  assert.equal(weightedMedian([1, 2, 3], [1, 1, 10]), 3);
  assert.equal(weightedMedian([5, 1, 3], [1, 1, 1]), 3);
  assert.equal(weightedMedian([], []), null);
  const units = Array.from({ length: 200 }, (_, i) => ({ num: i % 2 ? 1 : 0, den: 1, w: 1 }));
  const [lo, hi] = bootstrapRatio(units, 400, 1)!;
  assert.ok(lo < 0.5 && hi > 0.5 && hi - lo < 0.2, `${lo}..${hi}`);
  assert.deepEqual(bootstrapRatio(units, 100, 9), bootstrapRatio(units, 100, 9)); // reproducible
});

test("the bootstrap resamples within strata, so each stratum keeps its size", () => {
  // stratum 0 always retains, stratum 1 never: pooled resampling would vary the mix, stratified cannot.
  const units = [
    ...Array.from({ length: 10 }, () => ({ num: 1, den: 1, w: 1, stratum: 0 })),
    ...Array.from({ length: 10 }, () => ({ num: 0, den: 1, w: 1, stratum: 1 })),
  ];
  const [lo, hi] = bootstrapRatio(units, 200, 3)!;
  close(lo, 0.5); close(hi, 0.5);
  const [plo, phi] = bootstrapRatio(units.map(({ stratum, ...u }) => u), 200, 3)!;
  assert.ok(phi - plo > 0.1);
});

test("sampling is deterministic, stratified and monotone in exit size", () => {
  assert.equal(stratumOf(10), 0);
  assert.equal(stratumOf(1000), 1);
  assert.equal(stratumOf(30_000), 3);
  assert.equal(inclusionP(30_000), 1);
  assert.equal(unitHash("w", "2026-12-10"), unitHash("w", "2026-12-10"));
  let in0 = 0;
  for (let i = 0; i < 4000; i++) {
    const w = `wallet${i}`;
    if (isSampled(w, "2026-12-10", 10)) { in0++; assert.ok(isSampled(w, "2026-12-10", 1000), "a wallet sampled small stays sampled when it grows"); }
  }
  assert.ok(Math.abs(in0 / 4000 - inclusionP(10)) < 0.03);
});

test("a full first page covering a few hours of the window projects a bot", async () => {
  const { projectedRows, BOT_ROWS } = await import("../src/follow.ts");
  assert.ok(projectedRows(300, 3 * 3600, 48 * 3600) >= 2 * BOT_ROWS); // 300 trades in 3h of a 48h window
  assert.equal(projectedRows(300, 3600, 48 * 3600), 300); // one busy hour: no projection, keep fetching
  assert.ok(projectedRows(300, 30 * 3600, 48 * 3600) < 2 * BOT_ROWS); // 300 in 30h: an active human
  assert.equal(projectedRows(120, 600, 48 * 3600), 120); // not a full page: no projection
});

test("a coin in CoinGecko's stablecoins category is money, not a destination", () => {
  const metaStable = (a: string) => (a === "CASHx" ? { isStable: true } : undefined);
  // sell MEME1 for CASH, then buy MEME2 with CASH: one exit, redeployed into MEME2
  const ws = [wallet("w", 1, [sw(0, "MEME1", "CASHx", 100), sw(600, "CASHx", "MEME2", 100)])];
  const r = computeDayIndex(ws, { dayStart: D0, meta: metaStable, bootstrap: 0 });
  close(r.rates.byClass.longtail, 1);
  assert.equal(r.coverage.exits, 1);
});

test("a tokenized stock that only quotes the sold token's pool is a pass-through, not a destination", () => {
  // SC trades only against a stock: sold into it, the stock sold for SOL minutes later, SOL into MEME2
  const ws = ["a", "b", "c"].map((w) => wallet(w, 1, [sw(0, "SC", "STOCKx", 100), sw(120, "STOCKx", SOL, 100), sw(300, SOL, "MEME2", 100)]));
  const r = computeDayIndex(ws, { dayStart: D0, meta, bootstrap: 0 });
  close(r.stocks.share, 0);
  close(r.rates.byClass.longtail, 1);
  assert.deepEqual(r.magnets.map((m) => m.token), ["MEME2"]);
  assert.deepEqual(r.pairs.map((p) => [p.src, p.dst]), [["SC", "MEME2"]]);
});

test("magnets rank long-tail tokens only; holds in a pool's quote asset are not flows", () => {
  const ws = ["a", "b", "c"].map((w) => wallet(w, 1, [sw(0, "MEME1", JUP, 100)])); // sold into a JUP-quoted pool, kept the JUP
  const r = computeDayIndex(ws, { dayStart: D0, meta, bootstrap: 0 });
  close(r.rates.byClass.major, 0); // kept, not bought: parked in the pool's quote asset
  close(r.rates.inTransit, 1);
  assert.equal(r.magnets.length, 0);
  assert.equal(r.pairs.length, 0);
});

test("on a provisional day, rates are measured over exits observed for the whole horizon", () => {
  const a = wallet("a", 1, [sw(0, "A", SOL, 100), sw(10 * H, SOL, "B", 100)]);
  a.observedUntil = D0 + 25 * H; // A's 24h window complete
  const b = wallet("b", 1, [sw(20 * H, "C", SOL, 100)]);
  b.observedUntil = D0 + 25 * H; // C seen for only 5h: not counted as "not redeployed within 24h"
  const r = computeDayIndex([a, b], { dayStart: D0, meta, bootstrap: 0 });
  assert.equal(r.rates.horizonHours, 24);
  close(r.rates.horizonCoverage, 0.5);
  close(r.rates.retention, 1);

  // When most exit dollars have only a short follow-up, the headline horizon shortens instead.
  const big = wallet("b", 1, [sw(20 * H, "C", SOL, 300)]);
  big.observedUntil = D0 + 25 * H;
  const r2 = computeDayIndex([a, big], { dayStart: D0, meta, bootstrap: 0 });
  assert.equal(r2.rates.horizonHours, 1);
  close(r2.rates.retention, 0); // nobody had bought within an hour
});

test("the bot cutoff is a pace on day D, scaled to the part of the day seen", async () => {
  const { botThreshold } = await import("../src/build.ts");
  assert.equal(botThreshold(150, 24 * H), 150); // the whole day seen: 150 trades
  assert.equal(botThreshold(150, 20 * H), 125); // 20 hours seen: 125 trades is already 150 a day
  assert.equal(botThreshold(150, 40 * H), 150); // after the day ends, fetching later changes nothing
});

test("launchpad is the token's origin: a graduated pump.fun token on Raydium stays pump.fun", async () => {
  const { launchpadOf } = await import("../src/index.ts");
  assert.equal(launchpadOf("raydium", "Abc123pump"), "pump.fun");
  assert.equal(launchpadOf("letsbonk-fun", "Xyz789"), "bonk.fun");
  assert.equal(launchpadOf("raydium", "Xyz789"), "Other DEX");
});

test("stocks need three wallets to be listed, like magnets", () => {
  const one = [wallet("a", 1, [sw(0, "MEME1", SOL, 100), sw(60, SOL, "STOCKx", 100)])];
  const r = computeDayIndex(one, { dayStart: D0, meta, bootstrap: 0 });
  close(r.stocks.share, 1);
  assert.equal(r.stocks.top.length, 0);
});

test("proceeds parked in a pool's quote asset at the horizon are in transit, not idle", () => {
  const isT = (a: string) => (a === "STOCKx" ? { name: "Stock xStock" } : undefined);
  // sold into a stock-quoted pool, the stock sold 3h later, SOL into MEME2 at 3h05
  const w = wallet("w", 1, [sw(0, "SC", "STOCKx", 100), sw(3 * H, "STOCKx", SOL, 100), sw(3 * H + 300, SOL, "MEME2", 100)]);
  w.observedUntil = D0 + 2 * H; // only 2 hours seen: still parked
  const r = computeDayIndex([w], { dayStart: D0, meta: isT, bootstrap: 0 });
  assert.equal(r.rates.horizonHours, 1);
  close(r.rates.inTransit, 1);
  close(r.rates.notRedeployed, 0);
  const j = r.launchpads.cols.indexOf("In transit");
  close(r.launchpads.usd[0][j], 100);

  w.observedUntil = D0 + 25 * H; // fully seen: the hop is resolved into MEME2
  const r2 = computeDayIndex([w], { dayStart: D0, meta: isT, bootstrap: 0 });
  close(r2.rates.inTransit, 0);
  close(r2.rates.byClass.longtail, 1);
});

test("bot rules count $25+ transactions on day D, not swap legs", async () => {
  const { botTradeCount } = await import("../src/follow.ts");
  const legs = [
    { ts: D0 + 10, tx: "a", usd: 100 }, { ts: D0 + 10, tx: "a", usd: 100 }, // one routed swap, two legs
    { ts: D0 + 20, tx: "b", usd: 10 }, // under $25
    { ts: D0 + 30, tx: "c", usd: 50, anomalous: true },
    { ts: D0 + 25 * H, tx: "d", usd: 50 }, // the next day
    { ts: D0 + 40, tx: "e", usd: 25 },
  ];
  assert.equal(botTradeCount(legs, D0, D0 + 24 * H), 2);
});

test("a stock that quoted the sold pool and is never sold is a hold, not a stock purchase", () => {
  const isT = (a: string) => (a === "STOCKx" ? { name: "Stock xStock" } : undefined);
  const ws = ["a", "b", "c"].map((id) => wallet(id, 1, [sw(0, "SC", "STOCKx", 100)]));
  for (const w of ws) w.observedUntil = D0 + 49 * H;
  const r = computeDayIndex(ws, { dayStart: D0, meta: isT, bootstrap: 0 });
  close(r.rates.byClass.stock, 0);
  close(r.rates.inTransit, 1); // parked at 24 hours: not a purchase
  close(r.rates.notRedeployed, 0);
  close(r.stocks.share, 0);
});

test("a sale split into a direct swap and SOL prices each lot on its share of the amount", () => {
  // bought 1000 A for $100; sold all 1000 for $150 in one transaction: $90 to SOL, $60 straight into B
  const swaps = [
    sw(0, SOL, "A", 100, { toAmt: 1000 }),
    { id: "l1", ts: D0 + 600, tx: "split2", from: "A", to: SOL, usd: 90, fromAmt: 600, dex: "pumpswap" },
    { id: "l2", ts: D0 + 600, tx: "split2", from: "A", to: "B", usd: 60, fromAmt: 400, toAmt: 10, dex: "pumpswap" },
  ];
  const r = computeDayIndex([wallet("w", 1, swaps)], { dayStart: D0, meta, bootstrap: 0 });
  const [win, loss] = r.winnersLosers;
  assert.equal(loss.lots, 0, "a 50% gain split over two lots is not a loss");
  assert.equal(win.lots, 2);
});

test("examined wallets that add nothing (bots, no exit) widen the bootstrap: the bot share is resampled too", () => {
  const ws = Array.from({ length: 30 }, (_, i) => wallet(`v${i}`, 1, i % 2
    ? [sw(0, "MEME1", SOL, 100), sw(600, SOL, "MEME2", 100)]
    : [sw(0, "MEME1", SOL, 100)]));
  const fixed = computeDayIndex(ws, { dayStart: D0, meta, bootstrap: 400 }).rates.retentionCI!;
  const resampled = computeDayIndex(ws, { dayStart: D0, meta, bootstrap: 400, examined: [60] }).rates.retentionCI!;
  assert.ok(resampled[1] - resampled[0] >= fixed[1] - fixed[0] - 1e-9, `${resampled} vs ${fixed}`);
  const point = computeDayIndex(ws, { dayStart: D0, meta, bootstrap: 0, examined: [60] }).rates.retention;
  close(point, 0.5); // the point estimate does not change
});

test("activity groups count sales, not buys (buying is the outcome being measured)", () => {
  const w = { ...wallet("w", 1, [sw(0, "MEME1", SOL, 100), sw(60, SOL, "MEME2", 80)]), dayTrades: 30, daySales: 2 };
  const r = computeDayIndex([w], { dayStart: D0, meta, bootstrap: 0 });
  assert.equal(r.byActivity.find((g) => g.wallets)?.group.split(" (")[0], "Casual");
});

test("paired difference interval: one wallet in both groups moves both ratios together", () => {
  // Every wallet retains 80% at a profit and 60% at a loss: the difference is exactly 20 points in every draw.
  const units = Array.from({ length: 30 }, (_, i) => ({ numA: 80 * (i + 1), denA: 100 * (i + 1), numB: 60 * (i + 2), denB: 100 * (i + 2), w: 1 }));
  const ci = bootstrapRatioDiff(units, 200, 1)!;
  close(ci[0], 0.2, 1e-9); close(ci[1], 0.2, 1e-9);
});

test("daySalesOf counts long-tail sales on netted transactions, not routed buys", async () => {
  const { daySalesOf } = await import("../src/build.ts");
  const PUMP = "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn";
  const cl = (t: string) => (t === SOL ? "quote" : t === PUMP ? "major" : "longtail");
  const routed = [sw(0, SOL, PUMP, 100, { tx: "r1" }), sw(0, PUMP, "MEME2", 100, { tx: "r1" })]; // a buy through PUMP
  const viaMeme = [sw(60, SOL, "MEME1", 50, { tx: "r2" }), sw(60, "MEME1", "MEME2", 50, { tx: "r2" })]; // a buy through MEME1
  const sale = [sw(120, "MEME2", SOL, 80, { tx: "s1" })];
  assert.equal(daySalesOf([...routed, ...viaMeme, ...sale], D0, cl), 1);
});

test("identical-size sales by five or more wallets are flagged as a bundle", () => {
  const dump = (w: string) => wallet(w, 1, [sw(0, "MEME1", SOL, 100, { fromAmt: 498767.208 })]);
  const trader = (w: string, amt: number) => wallet(w, 1, [sw(0, "MEME1", SOL, 100, { fromAmt: amt }), sw(60, SOL, "MEME2", 100)]);
  const r = computeDayIndex([...["a", "b", "c", "d", "e"].map(dump), trader("f", 10), trader("g", 20)], { dayStart: D0, meta, bootstrap: 0 });
  close(r.sameSize.share, 5 / 7);
  assert.equal(r.sameSize.wallets, 5);
  close(r.sameSize.retentionWithout, 1);
  assert.deepEqual(r.feeders[0].sameSize, { wallets: 5, share: 5 / 7 });
  const four = computeDayIndex(["a", "b", "c", "d"].map(dump), { dayStart: D0, meta, bootstrap: 0 });
  assert.equal(four.sameSize.wallets, 0, "four wallets is not enough");
});
