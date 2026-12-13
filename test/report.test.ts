import { test } from "node:test";
import assert from "node:assert/strict";
import { computeDayIndex } from "../src/index.ts";
import { diffHalfWidth, mixStandardised, symbolOf, writeNote, xLength } from "../src/report.ts";
import type { DaySnapshot } from "../src/build.ts";

const SOL = "So11111111111111111111111111111111111111112";
const D0 = 1_796_860_800;
let n = 0;
const sw = (ts: number, from: string, to: string, usd: number) => ({ id: `i${++n}`, ts: D0 + ts, tx: `t${n}`, from, to, usd, dex: "pumpswap" });

function snapshot(final: boolean, followRate = 1): DaySnapshot {
  const idx = computeDayIndex(
    ["w1", "w2", "w3"].map((wallet) => ({ wallet, weight: 2 / 3, stratum: 0, observedUntil: D0 + 3 * 86400, swaps: [sw(0, "MEMEA", SOL, 1000), sw(600, SOL, "MEMEB", 700)] })),
    { dayStart: D0, meta: () => undefined, bootstrap: 0 },
  );
  return {
    ...idx, day: "2026-12-10", generatedAt: "", final, backfill: false, source: { pools: 100, liveFrom: 0, hourlyPools: new Array(24).fill(100), capped: [] }, inProgress: false, observedThrough: D0 + 20 * 3600,
    tape: { sellers: 10, exitUsd: 5000, bots: 1, botExitUsd: 100, bands: [] },
    sampling: { strata: [], followed: 3, bots: 0, sampled: Math.round(3 / followRate), followRate },
    sensitivity: { prorataTopPairs: [], window1h: 0, window6h: 0, window24h: 0, lifoRetention: 0.6, retentionRange: [0.6, 0.7], botCutoffs: [{ perDay: 150, wallets: 3, retention: 0.7, headline: true }] },
    tokens: { MEMEA: { symbol: "AAA", name: null, cls: "longtail", fdvUsd: null }, MEMEB: { symbol: "BBB", name: null, cls: "longtail", fdvUsd: null } },
    verification: { checked: 50, ok: 48, failures: [], rpc: "public mainnet RPC" },
  };
}

test("the note states the headline from the snapshot's own numbers", () => {
  const { markdown, thread } = writeNote(snapshot(true), { retention: 0.5 });
  assert.match(markdown, /Non-bot sellers on Solana's 100 busiest long-tail pools took \*\*\$2\.0k\*\* out of long-tail tokens/);
  assert.match(markdown, /oldest-first or newest-first gives 60%–70%/);
  assert.match(markdown, /\*\*70%\*\* of it was back/);
  assert.match(markdown, /up 20\.0 points from the day before/);
  assert.match(markdown, /Strongest magnet: \*\*BBB\*\*/);
  assert.match(markdown, /48 of 50 sampled sell and buy trades re-checked/);
  assert.ok(!/undefined|NaN/.test(markdown + thread.join("")));
  for (const post of thread) assert.ok(xLength(post) <= 280, `post too long: ${xLength(post)}`);
});

test("a provisional day says so, and is not compared with a final one", () => {
  const { markdown, thread } = writeNote(snapshot(false), { retention: 0.5, final: true });
  assert.match(markdown, /provisional/);
  assert.match(thread[0], /provisional/);
  assert.ok(!/from the day before/.test(markdown));
  assert.match(markdown, /trades seen to 10 Dec 20:00 UTC/);
});

test("a provisional day read at a shorter window is compared with the previous final day at that window", () => {
  const s = snapshot(false);
  s.rates.horizonHours = 12;
  const { markdown } = writeNote(s, { day: "2026-12-09", retention: 0.77, final: true, retByLag: { "12h": 0.6, "24h": 0.77 } });
  assert.match(markdown, /At the same 12-hour window that is up 10\.0 points from 9 Dec/);
  assert.match(markdown, /The 24-hour figure is usually higher: 9 Dec read 60% at 12 hours and 77% at 24/);
  assert.ok(!/3 points below to 5 points above/.test(markdown), "the 24-hour replay caveat is for 24-hour readings only");
  const at24 = snapshot(false);
  assert.match(writeNote(at24, { retention: 0.5, final: true }).markdown, /3 points below to 5 points above the final figure/);
});

test("the thread's opener keeps its hook within X's 280, emoji counted double", () => {
  const s = snapshot(false);
  s.source.pools = 176;
  s.sensitivity.botCutoffs = [75, 150, 450].map((perDay) => ({ perDay, wallets: 3, retention: 0.7, headline: perDay === 150 }));
  const { thread } = writeNote(s);
  assert.ok(thread[0].endsWith("🧵"), thread[0]);
  for (const post of thread) assert.ok(xLength(post) <= 280 && !post.endsWith("…"), `post cut: ${post}`);
  assert.equal(xLength("a🧵"), 3);
});

test("the dollar total waits until 90% of sampled sellers are followed", () => {
  const { markdown, thread } = writeNote(snapshot(true, 0.5));
  assert.ok(!/\$2\.0k/.test(markdown.split("\n")[2]), "no dollar figure in the headline");
  assert.match(markdown, /\*\*70%\*\* of the money non-bot sellers on Solana's 100 busiest long-tail pools took out/);
  assert.match(markdown, /once 90% of sampled sellers are followed/);
  assert.ok(!/\$2\.0k/.test(thread[0]));
});

test("mix-standardised retention re-weights each group to the other day's exit shares", () => {
  const g = [{ group: "Casual", retention: 0.4, exitUsd: 50 }, { group: "Busy", retention: 0.8, exitUsd: 50 }];
  // Today 60% overall; with yesterday's mix (mostly busy sellers) the same behaviour reads 72%.
  assert.ok(Math.abs((mixStandardised(g, { Casual: 0.2, Busy: 0.8 }) as number) - 0.72) < 1e-9);
  assert.equal(mixStandardised(g, { Casual: 1 }), null, "groups must match");
  assert.equal(mixStandardised(g, undefined), null);
  assert.ok(Math.abs((diffHalfWidth([0.6, 0.64], [0.7, 0.73]) as number) - 0.025) < 1e-9);
  assert.equal(diffHalfWidth(null, [0.7, 0.73]), null);
});

test("symbolOf tells apart two mints that share a symbol", () => {
  const s = { tokens: { AAAA111: { symbol: "Punch" }, BBBB222: { symbol: "PUNCH" }, CCCC333: { symbol: "TA" } } } as any;
  assert.equal(symbolOf(s, "AAAA111"), "Punch (AAAA…)");
  assert.equal(symbolOf(s, "CCCC333"), "TA");
});

test("paceChanges calls a direction only when every bot pace agrees", async () => {
  const { paceChanges } = await import("../src/report.ts");
  const cuts = [{ perDay: 75, retention: 0.624 }, { perDay: 150, retention: 0.671 }, { perDay: 450, retention: 0.761 }];
  const mixed = paceChanges(cuts, { 75: 0.625, 150: 0.692, 450: 0.747 })!;
  assert.equal(mixed.robust, false);
  assert.match(mixed.text, /−0\.1, −2\.1, \+1\.4 points: its direction depends/);
  assert.equal(paceChanges(cuts, { 75: 0.69, 150: 0.75, 450: 0.79 })!.robust, true);
  assert.equal(paceChanges(cuts, undefined), null);
});
