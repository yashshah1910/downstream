import { test } from "node:test";
import assert from "node:assert/strict";
import { attribute, type Swap } from "../src/attribution.ts";

const SOL = "SOL", USDC = "USDC";
const isMoney = (t: string) => t === SOL || t === USDC;
let n = 0;
const sw = (ts: number, from: string, to: string, usd: number, tx = `tx${++n}`): Swap => ({ id: `id${n}_${ts}`, ts, tx, from, to, usd, dex: "pumpswap" });
const H = 3600;
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} != ${b}`);

test("exit then two buys: FIFO splits the lot in time order", () => {
  const r = attribute([sw(0, "A", SOL, 100), sw(600, SOL, "B", 60), sw(2 * H, SOL, "C", 60)], { isMoney });
  assert.equal(r.edges.length, 2);
  assert.deepEqual(r.edges.map((e) => [e.src, e.dst, e.usd, e.lag]), [["A", "B", 60, 600], ["A", "C", 40, 7200]]);
  assert.equal(r.lots[0].firstUseLag, 600);
  close(r.lots[0].remaining, 0);
  close(r.freshBuysUsd, 20); // the last $20 of C was paid with money that was not A's proceeds
});

test("a lot older than the window is not redeployed", () => {
  const r = attribute([sw(0, "A", SOL, 100), sw(25 * H, SOL, "B", 50)], { isMoney });
  assert.equal(r.edges.length, 0);
  close(r.lots[0].remaining, 100);
  assert.equal(r.lots[0].firstUseLag, null);
  close(r.freshBuysUsd, 50);
});

test("window boundary is inclusive at exactly 24h", () => {
  const r = attribute([sw(0, "A", SOL, 100), sw(24 * H, SOL, "B", 50)], { isMoney });
  assert.equal(r.edges.length, 1);
});

test("FIFO takes the oldest lot first; pro-rata splits by what is left", () => {
  const swaps = () => [sw(0, "A", SOL, 50), sw(60, "B", SOL, 50), sw(120, SOL, "C", 70)];
  const f = attribute(swaps(), { isMoney, method: "fifo" });
  assert.deepEqual(f.edges.map((e) => [e.src, e.usd]), [["A", 50], ["B", 20]]);
  const p = attribute(swaps(), { isMoney, method: "prorata" });
  assert.deepEqual(p.edges.map((e) => [e.src, e.usd]), [["A", 35], ["B", 35]]);
  // both methods redeploy the same total; only the source split differs
  close(f.edges.reduce((a, e) => a + e.usd, 0), p.edges.reduce((a, e) => a + e.usd, 0));
});

test("a direct token-to-token swap is an edge with zero lag", () => {
  const r = attribute([sw(0, "A", "B", 80)], { isMoney });
  assert.deepEqual(r.edges.map((e) => [e.src, e.dst, e.usd, e.lag, e.direct]), [["A", "B", 80, 0, true]]);
  assert.equal(r.lots[0].direct, true);
});

test("a routed swap (A->SOL->B in one tx) nets to A->B whatever order the legs arrive in", () => {
  const r = attribute([sw(100, SOL, "B", 99, "route"), sw(100, "A", SOL, 100, "route")], { isMoney });
  assert.equal(r.edges.length, 1);
  assert.deepEqual([r.edges[0].src, r.edges[0].dst, r.edges[0].lag], ["A", "B", 0]);
  close(r.edges[0].usd, 99);
  assert.equal(r.lots.length, 1, "the $1 of slippage is not a separate exit");
});

test("a routed exit through a non-money hop (A->PUMP->SOL) is one exit of A, not a buy of PUMP", () => {
  const r = attribute([sw(0, "A", "PUMP", 100, "r"), sw(0, "PUMP", SOL, 98, "r"), sw(60, SOL, "B", 50)], { isMoney });
  assert.deepEqual(r.lots.map((l) => [l.token, l.usd]), [["A", 100]]);
  assert.deepEqual(r.edges.map((e) => [e.src, e.dst, e.usd]), [["A", "B", 50]]);
});

test("a routed buy through a non-money hop (SOL->PUMP->B) buys B with open proceeds", () => {
  const r = attribute([sw(0, "A", SOL, 100), sw(30, SOL, "PUMP", 80, "r"), sw(30, "PUMP", "B", 79, "r")], { isMoney });
  assert.deepEqual(r.edges.map((e) => [e.src, e.dst, Math.round(e.usd), e.lag]), [["A", "B", 79, 30]]);
});

test("a multi-leg A->X->B with a non-money hop is a direct A->B", () => {
  const r = attribute([sw(0, "A", "X", 50, "r"), sw(0, "X", "B", 50, "r")], { isMoney });
  assert.deepEqual(r.edges.map((e) => [e.src, e.dst, e.usd, e.direct]), [["A", "B", 50, true]]);
});

test("money-to-money swaps keep the proceeds tagged", () => {
  const r = attribute([sw(0, "A", USDC, 100), sw(10, USDC, SOL, 100), sw(20, SOL, "B", 100)], { isMoney });
  assert.deepEqual(r.edges.map((e) => [e.src, e.dst, e.usd]), [["A", "B", 100]]);
});

test("a transaction that buys and sells the same token (arbitrage) is ignored", () => {
  const r = attribute([sw(0, SOL, "X", 100, "arb"), sw(0, "X", SOL, 101, "arb"), sw(5, SOL, "B", 10)], { isMoney });
  assert.equal(r.edges.length, 0);
  assert.equal(r.lots.length, 0);
  assert.equal(r.skippedArbTxs, 1);
  close(r.freshBuysUsd, 10);
});

test("buys before any exit are fresh money, not redeployment", () => {
  const r = attribute([sw(0, SOL, "B", 40), sw(10, "A", SOL, 100), sw(20, SOL, "C", 30)], { isMoney });
  assert.deepEqual(r.edges.map((e) => [e.src, e.dst, e.usd]), [["A", "C", 30]]);
  close(r.freshBuysUsd, 40);
});

test("anomalous and zero-value trades are skipped", () => {
  const a = sw(0, "A", SOL, 100);
  a.anomalous = true;
  const r = attribute([a, sw(10, "B", SOL, 0), sw(20, SOL, "C", 30)], { isMoney });
  assert.equal(r.lots.length, 0);
  assert.equal(r.edges.length, 0);
});

test("rebuying the same token is an edge to itself", () => {
  const r = attribute([sw(0, "A", SOL, 100), sw(300, SOL, "A", 100)], { isMoney });
  assert.deepEqual(r.edges.map((e) => [e.src, e.dst]), [["A", "A"]]);
});

const isTransit = (t: string) => t === "WBTC";

test("proceeds parked in a transit asset keep their tag: A->WBTC, WBTC->SOL, SOL->B is A->B", () => {
  const r = attribute([sw(0, "A", "WBTC", 100), sw(600, "WBTC", SOL, 100), sw(1200, SOL, "B", 100)], { isMoney, isTransit });
  assert.deepEqual(r.edges.map((e) => [e.src, e.dst, e.usd, e.lag]), [["A", "B", 100, 1200]]);
  assert.deepEqual(r.lots.map((l) => l.token), ["A"], "selling the parked WBTC is not a separate exit");
});

test("a transit asset held to the end counts as a move into it", () => {
  const r = attribute([sw(0, "A", "WBTC", 100)], { isMoney, isTransit });
  assert.deepEqual(r.edges.map((e) => [e.src, e.dst, e.usd, e.lag]), [["A", "WBTC", 100, 24 * H]], "a hold is known only when the window closes");
});

test("parked proceeds swapped straight into B go to B, partial releases split", () => {
  const r = attribute([sw(0, "A", "WBTC", 100), sw(60, "WBTC", "B", 40), sw(120, "WBTC", SOL, 30), sw(180, SOL, "C", 30)], { isMoney, isTransit });
  const got = r.edges.map((e) => [e.src, e.dst, Math.round(e.usd)]).sort();
  assert.deepEqual(got, [["A", "B", 40], ["A", "C", 30], ["A", "WBTC", 30]]);
});

test("parked proceeds released after the window count as held in the transit asset", () => {
  const r = attribute([sw(0, "A", "WBTC", 100), sw(30 * H, "WBTC", SOL, 100), sw(30 * H + 60, SOL, "B", 100)], { isMoney, isTransit });
  assert.deepEqual(r.edges.map((e) => [e.src, e.dst, e.usd]), [["A", "WBTC", 100]]);
});

test("selling WBTC that was never parked is an ordinary exit of WBTC", () => {
  const r = attribute([sw(0, SOL, "WBTC", 50), sw(60, "WBTC", SOL, 50), sw(120, SOL, "B", 50)], { isMoney, isTransit });
  assert.deepEqual(r.edges.map((e) => [e.src, e.dst]), [["WBTC", "B"]]);
});

test("released parked proceeds rejoin the queue in exit-time order (FIFO still spends the oldest first)", () => {
  // A parks in WBTC at t=0, C exits to SOL at t=60, the WBTC is sold at t=120: A is older, so B is funded by A.
  const r = attribute([sw(0, "A", "WBTC", 50), sw(60, "C", SOL, 50), sw(120, "WBTC", SOL, 50), sw(180, SOL, "B", 50)], { isMoney, isTransit });
  assert.deepEqual(r.edges.map((e) => [e.src, e.dst, e.usd]), [["A", "B", 50]]);
});

test("LIFO spends the newest proceeds first; FIFO and LIFO redeploy the same total", () => {
  const swaps = () => [sw(0, "A", SOL, 50), sw(60, "B", SOL, 50), sw(120, SOL, "C", 70)];
  const l = attribute(swaps(), { isMoney, method: "lifo" });
  assert.deepEqual(l.edges.map((e) => [e.src, e.usd]), [["B", 50], ["A", 20]]);
  const f = attribute(swaps(), { isMoney, method: "fifo" });
  close(l.edges.reduce((a, e) => a + e.usd, 0), f.edges.reduce((a, e) => a + e.usd, 0));
});

test("a routing hop is recognised from token amounts even when the two pools price it 15% apart", () => {
  const tx = "hop-priced-apart";
  const legs: Swap[] = [
    { id: "h1", ts: 0, tx, from: "A", to: "PUMP", usd: 100, fromAmt: 1000, toAmt: 5000, dex: "pumpswap" },
    { id: "h2", ts: 0, tx, from: "PUMP", to: SOL, usd: 85, fromAmt: 5000, toAmt: 0.5, dex: "raydium" },
  ];
  const r = attribute(legs, { isMoney });
  assert.deepEqual(r.lots.map((l) => l.token), ["A"], "PUMP in = PUMP out, so it is a hop, not a purchase of PUMP");
  assert.equal(r.edges.length, 0);
});

test("without token amounts the USD test still applies", () => {
  const tx = "hop-no-amounts";
  const legs: Swap[] = [
    { id: "n1", ts: 0, tx, from: "A", to: "PUMP", usd: 100, dex: "pumpswap" },
    { id: "n2", ts: 0, tx, from: "PUMP", to: SOL, usd: 95, dex: "raydium" },
  ];
  assert.deepEqual(attribute(legs, { isMoney }).lots.map((l) => l.token), ["A"]);
});

test("proceeds still parked when observation ends inside the window are undecided, not a hold", () => {
  const open = attribute([sw(0, "A", "WBTC", 100)], { isMoney, isTransit, observedUntil: 2 * H });
  assert.equal(open.edges.length, 0);
  const closed = attribute([sw(0, "A", "WBTC", 100)], { isMoney, isTransit, observedUntil: 25 * H });
  assert.deepEqual(closed.edges.map((e) => [e.dst, e.held]), [["WBTC", true]]);
});

test("a route with a gap (meme → WBTC → cbBTC, then a money leg) is an exit, not a cbBTC hold", () => {
  const isTransit = (t: string) => t === "WBTC" || t === "cbBTC";
  const tx = "gap";
  const swaps = [sw(0, "MEME", "WBTC", 100, tx), sw(0, "WBTC", "cbBTC", 100, tx), sw(0, USDC, SOL, 100, tx), sw(600, SOL, "B", 100)];
  const r = attribute(swaps, { isMoney, isTransit, windowSec: 24 * H, observedUntil: 48 * H });
  assert.equal(r.edges.filter((e) => e.held).length, 0);
  close(r.edges.filter((e) => e.dst === "B").reduce((a, e) => a + e.usd, 0), 100);
});

test("the gap rule leaves genuine buys alone", () => {
  const isTransit = (t: string) => t === "cbBTC" || t === "STOCKx";
  const run = (swaps: Swap[]) => attribute(swaps, { isMoney, isTransit, windowSec: 24 * H, observedUntil: 48 * H });
  // MEME → SOL → cbBTC in one transaction: a real move into cbBTC (kept to the end: a hold)
  let r = run([sw(0, "MEME", SOL, 100, "t1"), sw(0, SOL, "cbBTC", 100, "t1")]);
  close(r.edges.filter((e) => e.dst === "cbBTC").reduce((a, e) => a + e.usd, 0), 100);
  // a stock bought with MEME proceeds plus the wallet's own SOL
  r = run([sw(0, "MEME", SOL, 100, "t2"), sw(0, SOL, "STOCKx", 150, "t2")]);
  close(r.edges.filter((e) => e.dst === "STOCKx").reduce((a, e) => a + e.usd, 0), 100);
  // a small SOL → USDC leg beside a cbBTC buy is not a gap
  r = run([sw(0, "MEME", "cbBTC", 65, "t3"), sw(0, SOL, USDC, 5, "t3")]);
  close(r.edges.filter((e) => e.dst === "cbBTC").reduce((a, e) => a + e.usd, 0), 65);
  // a USDC → cbBTC buy with a stray $3 USDC → SOL leg: still a buy, the proceeds not lost
  r = run([sw(0, "MEME", USDC, 100, "t4"), sw(60, USDC, "cbBTC", 95, "t5"), sw(60, USDC, SOL, 3, "t5")]);
  close(r.edges.filter((e) => e.dst === "cbBTC").reduce((a, e) => a + e.usd, 0), 95);
});
