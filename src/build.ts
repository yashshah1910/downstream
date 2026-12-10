// Build step: reads followed wallets from SQLite, computes each day's index, and writes the JSON
// snapshots the dashboard reads (web/data). Reads are bounded: one indexed range query per wallet.
import { writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Db } from "./db.ts";
import { ROOT, hasProKey, config } from "./config.ts";
import { computeDayIndex, type DayIndex, type WalletInput } from "./index.ts";
import { tapeBots, tapeSellers, tokenMetaMap } from "./follow.ts";
import { inclusionP, isSampled, stratumOf, STRATA } from "./sample.ts";
import { DAY, dayStart } from "./days.ts";
import type { Swap } from "./attribution.ts";
import { api, pro } from "./onchain.ts";
import { refreshTokenizedAssets } from "./rwa.ts";
import { verifyEvidence } from "./verify.ts";
import { classify, LST, MAJOR, QUOTE, type TokenMeta } from "./tokens.ts";

export const OUT = resolve(ROOT, "web/data");
/** A day needs this many followed wallets to be the one the dashboard opens on. */
export const LATEST_MIN_WALLETS = 200;

/** Wallets with fewer $25+ trades than this on the day's tape form the stricter-bot-rule sensitivity check. */
export const STRICT_TAPE_TRADES = 50;

export interface WalletInputs {
  inputs: WalletInput[];
  bots: { wallets: number; tapeExitUsd: number };
  tape: { sellers: number; exitUsd: number };
  /** Sampled sellers in scope (not known bots) and how many of them have been followed, per stratum. */
  response: { sampled: number[]; followed: number[] };
  tapeTrades: Map<string, number>;
}

/**
 * Followed wallets of `day` with their weights. A wallet's weight is 1/p for its stratum, scaled by
 * sampled/followed in that stratum, so sampled sellers not followed yet are stood for by those that were
 * (a nonresponse adjustment) instead of silently dropping out of the totals.
 */
export function walletInputs(db: Db, day: string): WalletInputs {
  const d0 = dayStart(day);
  const sellers = tapeSellers(db, day);
  const tapeBotSet = tapeBots(db, day);
  const tapeTrades = new Map<string, number>();
  for (const r of db.prepare("SELECT wallet, COUNT(*) c FROM trades WHERE source='pool' AND ts >= ? AND ts < ? GROUP BY wallet").all(d0, d0 + DAY) as any[])
    tapeTrades.set(r.wallet, r.c);
  const follows = db.prepare("SELECT wallet, status, fetched_until FROM follows WHERE day=?").all(day) as any[];
  const q = db.prepare(`SELECT id, ts, tx, pool, dex, from_token, to_token, usd, from_amt, to_amt, anomalous
    FROM trades WHERE wallet=? AND ts >= ? AND ts < ?`);
  const sampled = STRATA.map(() => 0), followed = STRATA.map(() => 0);
  for (const [w, usd] of sellers) if (!tapeBotSet.has(w) && isSampled(w, day, usd)) sampled[stratumOf(usd)]++;
  const inputs: WalletInput[] = [];
  const botSet = new Set(tapeBotSet);
  for (const f of follows) {
    const usd = sellers.get(f.wallet);
    if (usd === undefined || !isSampled(f.wallet, day, usd) || tapeBotSet.has(f.wallet)) continue;
    if (f.status === "bot") { botSet.add(f.wallet); sampled[stratumOf(usd)]--; continue; } // found to be a bot: out of scope
    const swaps: Swap[] = (q.all(f.wallet, d0, d0 + 2 * DAY) as any[]).map((r) => ({
      id: r.id, ts: r.ts, tx: r.tx, pool: r.pool, dex: r.dex, from: r.from_token, to: r.to_token, usd: r.usd,
      fromAmt: r.from_amt, toAmt: r.to_amt, anomalous: !!r.anomalous,
    }));
    followed[stratumOf(usd)]++;
    inputs.push({ wallet: f.wallet, weight: 1 / inclusionP(usd), stratum: stratumOf(usd), observedUntil: f.fetched_until, swaps });
  }
  for (const wi of inputs) wi.weight *= sampled[wi.stratum] / followed[wi.stratum];
  let botUsd = 0, total = 0;
  for (const [w, usd] of sellers) { total += usd; if (botSet.has(w)) botUsd += usd; }
  return {
    inputs, tapeTrades, response: { sampled, followed },
    bots: { wallets: [...sellers.keys()].filter((w) => botSet.has(w)).length, tapeExitUsd: botUsd },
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
const num = (v: unknown) => { const x = Number(v); return v != null && Number.isFinite(x) ? x : null; };

export interface DaySnapshot extends DayIndex {
  day: string;
  generatedAt: string;
  final: boolean;
  tape: { sellers: number; exitUsd: number; bots: number; botExitUsd: number };
  /** followRate: share of sampled, in-scope sellers that have been followed. The dollar headline waits for 90%. */
  sampling: { strata: { name: string; p: number; sampled: number; followed: number }[]; followed: number; sampled: number; followRate: number };
  sensitivity: {
    prorataTopPairs: { src: string; dst: string; fifoUsd: number; prorataUsd: number }[];
    window1h: number; window6h: number; window24h: number;
    /** Retention when buys spend the newest proceeds first; with FIFO it brackets the day-edge effect. */
    lifoRetention: number;
    retentionRange: [number, number];
    /** Retention among wallets with under STRICT_TAPE_TRADES trades on the tape. */
    strictBots: { maxTapeTrades: number; wallets: number; retention: number };
  };
  tokens: Record<string, { symbol: string | null; name: string | null; cls: string; fdvUsd: number | null }>;
  verification: { checked: number; ok: number; failures: { sellTx: string; buyTx: string; detail: string }[]; rpc: string } | null;
  backfill: boolean;
}

export async function buildDay(db: Db, day: string, enrich = hasProKey(), verify = true): Promise<DaySnapshot | null> {
  const { inputs, bots, tape, response, tapeTrades } = walletInputs(db, day);
  if (!inputs.length) return null;
  if (enrich) await refreshTokenizedAssets(db, (s) => console.log(s)).catch((e) => console.error(`stock list: ${e.message}`));
  let metaMap = tokenMetaMap(db);
  const meta = (a: string): TokenMeta | undefined => metaMap.get(a) ?? undefined;
  const d0 = dayStart(day);
  const fifo = computeDayIndex(inputs, { dayStart: d0, meta, bootstrap: 500 });
  const pr = computeDayIndex(inputs, { dayStart: d0, meta, method: "prorata", bootstrap: 0 });
  const lifo = computeDayIndex(inputs, { dayStart: d0, meta, method: "lifo", bootstrap: 0 });
  const strictInputs = inputs.filter((w) => (tapeTrades.get(w.wallet) ?? 0) < STRICT_TAPE_TRADES);
  const strict = computeDayIndex(strictInputs, { dayStart: d0, meta, bootstrap: 0 });
  const sampledN = response.sampled.reduce((a, b) => a + b, 0), followedN = response.followed.reduce((a, b) => a + b, 0);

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
    tokens[a] = { symbol: m?.symbol ?? QUOTE[a] ?? LST[a] ?? MAJOR[a] ?? null, name: m?.name ?? null, cls: classify(a, m ?? undefined), fdvUsd: m?.fdvUsd ?? null };
  }
  const lag = (w: string) => fifo.rates.byLag.find((l) => l.within === w)?.retention ?? 0;
  let verification: DaySnapshot["verification"] = null;
  if (verify) {
    const v = await verifyEvidence(db, fifo.evidence, 50, (s) => console.error(s));
    verification = { ...v, rpc: config.rpcUrl.includes("api.mainnet-beta.solana.com") ? "public mainnet RPC" : "configured mainnet RPC" };
  }
  const firstTape = (db.prepare("SELECT MIN(first_seen) m FROM pools").get() as any).m ?? 0;
  return {
    ...fifo,
    day,
    generatedAt: new Date().toISOString(),
    final: fifo.coverage.windowComplete > 0.999,
    tape: { sellers: tape.sellers, exitUsd: tape.exitUsd, bots: bots.wallets, botExitUsd: bots.tapeExitUsd },
    sampling: {
      strata: STRATA.map((s, i) => ({ name: s.name, p: s.p, sampled: response.sampled[i], followed: response.followed[i] })),
      followed: followedN, sampled: sampledN, followRate: sampledN ? followedN / sampledN : 0,
    },
    sensitivity: {
      prorataTopPairs: fifo.pairs.slice(0, 10).map((p) => ({ src: p.src, dst: p.dst, fifoUsd: p.usd, prorataUsd: prPairs.get(`${p.src}>${p.dst}`) ?? 0 })),
      window1h: lag("1h"), window6h: lag("6h"), window24h: lag("24h"),
      lifoRetention: lifo.rates.retention,
      retentionRange: [Math.min(fifo.rates.retention, lifo.rates.retention), Math.max(fifo.rates.retention, lifo.rates.retention)],
      strictBots: { maxTapeTrades: STRICT_TAPE_TRADES, wallets: strict.coverage.wallets, retention: strict.rates.retention },
    },
    tokens,
    verification,
    backfill: firstTape > dayStart(day) + 3600,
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
    retentionCI: snap.rates.retentionCI, byClass: snap.rates.byClass, reloadMin: snap.reload.medianMinutes,
    wallets: snap.coverage.wallets, exitUsd: snap.coverage.exitUsdWeighted, stocksShare: snap.stocks.share, backfill: snap.backfill,
    followRate: snap.sampling.followRate, retentionRange: snap.sensitivity.retentionRange,
    verified: snap.verification ? [snap.verification.ok, snap.verification.checked] : null,
  };
  idx.days = [...idx.days.filter((d: any) => d.day !== snap.day), row].sort((a: any, b: any) => a.day.localeCompare(b.day));
  // The front page opens on the latest well-covered day; until one exists, on the best-covered day so far.
  idx.latest = idx.days.filter((d: any) => d.wallets >= LATEST_MIN_WALLETS).at(-1)?.day
    ?? [...idx.days].sort((a: any, b: any) => b.wallets - a.wallets)[0]?.day ?? snap.day;
  if (fng?.length) idx.fearGreed = fng;
  idx.generatedAt = new Date().toISOString();
  writeFileSync(idxPath, JSON.stringify(idx, null, 1));
}
