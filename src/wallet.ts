// "Your flow": the same attribution run on one wallet's last 7 days, compared with the crowd.
import { api } from "./onchain.ts";
import { attribute, type Swap } from "./attribution.ts";
import { classify } from "./tokens.ts";
import { weightedMedian } from "./stats.ts";
import type { Db } from "./db.ts";
import { tokenMetaMap } from "./follow.ts";

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const WINDOW_SEC = 86_400;
const cache = new Map<string, { at: number; body: unknown }>();

export async function walletFlow(db: Db, wallet: string): Promise<unknown> {
  if (!BASE58.test(wallet)) throw Object.assign(new Error("That is not a Solana address."), { status: 400 });
  const hit = cache.get(wallet);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.body;
  const to = Math.floor(Date.now() / 1000) - 120;
  const from = to - 7 * 86_400;
  const iso = (t: number) => new Date(t * 1000).toISOString().slice(0, 16);
  const swaps: Swap[] = [];
  let cursor: string | undefined, pages = 0;
  do {
    const doc = await api.walletTrades(wallet, iso(from), iso(to), cursor);
    for (const t of doc.data) {
      const a = t.attributes;
      swaps.push({ id: t.id, ts: Date.parse(a.block_timestamp) / 1000, tx: a.tx_hash, dex: a.pool_dex ?? null, from: a.from_token_address,
        to: a.to_token_address, usd: Number(a.volume_in_usd) || 0, fromAmt: Number(a.from_token_amount), toAmt: Number(a.to_token_amount), anomalous: !!a.is_anomalous });
    }
    cursor = doc.meta?.next_cursor ?? undefined;
  } while (cursor && ++pages < 5);
  const meta = tokenMetaMap(db);
  const m = (a: string) => meta.get(a) ?? undefined;
  const r = attribute(swaps, { isMoney: (t) => classify(t, m(t)) === "quote", isTransit: (t) => ["major", "lst", "stock"].includes(classify(t, m(t))), observedUntil: to });
  // Like the index, read at 24 hours: only exits whose 24-hour window has closed count.
  const allLots = r.lots.filter((l) => classify(l.token, m(l.token)) === "longtail");
  const lots = allLots.filter((l) => l.ts <= to - WINDOW_SEC);
  const lotIdx = new Set(lots.map((l) => l.idx));
  // Like the index: a hold of a pool's quote asset is "parked", not a purchase.
  const edges = r.edges.filter((e) => lotIdx.has(e.lot) && !e.held);
  const parkedUsd = r.edges.filter((e) => lotIdx.has(e.lot) && e.held).reduce((a, e) => a + e.usd, 0);
  const exitUsd = lots.reduce((a, l) => a + l.usd, 0);
  const cls = (e: { src: string; dst: string }) => (e.src === e.dst ? "same" : classify(e.dst, m(e.dst)));
  const byClass: Record<string, number> = { longtail: 0, same: 0, major: 0, stock: 0, lst: 0 };
  for (const e of edges) byClass[cls(e)] = (byClass[cls(e)] ?? 0) + e.usd;
  const reload = lots.map((l) => edges.filter((e) => e.lot === l.idx && cls(e) === "longtail").map((e) => e.lag)).filter((x) => x.length).map((x) => Math.min(...x) / 60);
  const dests = new Map<string, number>();
  for (const e of edges) if (e.src !== e.dst) dests.set(e.dst, (dests.get(e.dst) ?? 0) + e.usd);
  const body = {
    wallet, from, to, trades: swaps.length, truncated: Boolean(cursor),
    exits: lots.length, exitUsd, recentExits: allLots.length - lots.length,
    redeployed: exitUsd ? edges.reduce((a, e) => a + e.usd, 0) / exitUsd : 0,
    parked: exitUsd ? parkedUsd / exitUsd : 0,
    retention: exitUsd ? (byClass.longtail + byClass.same) / exitUsd : 0,
    byClass: Object.fromEntries(Object.entries(byClass).map(([k, v]) => [k, exitUsd ? v / exitUsd : 0])),
    medianReloadMin: weightedMedian(reload, reload.map(() => 1)),
    topDestinations: [...dests].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([token, usd]) => ({ token, usd, symbol: meta.get(token)?.symbol ?? null })),
  };
  cache.set(wallet, { at: Date.now(), body });
  return body;
}
