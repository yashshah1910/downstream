import { test } from "node:test";
import assert from "node:assert/strict";
import { computeDayIndex } from "../src/index.ts";
import { writeNote } from "../src/report.ts";
import type { DaySnapshot } from "../src/build.ts";

const SOL = "So11111111111111111111111111111111111111112";
const D0 = 1_796_860_800;
let n = 0;
const sw = (ts: number, from: string, to: string, usd: number) => ({ id: `i${++n}`, ts: D0 + ts, tx: `t${n}`, from, to, usd, dex: "pumpswap" });

function snapshot(final: boolean): DaySnapshot {
  const idx = computeDayIndex(
    ["w1", "w2", "w3"].map((wallet) => ({ wallet, weight: 2 / 3, stratum: 0, observedUntil: D0 + 3 * 86400, swaps: [sw(0, "MEMEA", SOL, 1000), sw(600, SOL, "MEMEB", 700)] })),
    { dayStart: D0, meta: () => undefined, bootstrap: 0 },
  );
  return {
    ...idx, day: "2026-12-10", generatedAt: "", final, backfill: false,
    tape: { sellers: 10, exitUsd: 5000, bots: 1, botExitUsd: 100 },
    sampling: { strata: [], followed: 1 },
    sensitivity: { prorataTopPairs: [], window1h: 0, window6h: 0, window24h: 0 },
    tokens: { MEMEA: { symbol: "AAA", name: null, cls: "longtail", fdvUsd: null }, MEMEB: { symbol: "BBB", name: null, cls: "longtail", fdvUsd: null } },
    verification: { checked: 50, ok: 48, failures: [], rpc: "public mainnet RPC" },
  };
}

test("the note states the headline from the snapshot's own numbers", () => {
  const { markdown, thread } = writeNote(snapshot(true), { retention: 0.5 });
  assert.match(markdown, /Sellers took \*\*\$2\.0k\*\* out of long-tail Solana tokens/);
  assert.match(markdown, /\*\*70%\*\* of it was back/);
  assert.match(markdown, /up 20\.0 points from the day before/);
  assert.match(markdown, /Strongest magnet: \*\*BBB\*\*/);
  assert.match(markdown, /48 of 50 sampled/);
  assert.ok(!/undefined|NaN/.test(markdown + thread.join("")));
  for (const post of thread) assert.ok(post.length <= 280, `post too long: ${post.length}`);
});

test("a provisional day says so", () => {
  const { markdown, thread } = writeNote(snapshot(false));
  assert.match(markdown, /provisional/);
  assert.match(thread[0], /provisional/);
});
