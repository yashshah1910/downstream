// Classification from CoinGecko's own categories, refreshed at most once a day (~12 calls):
// a Solana mint is "stock" when its coin is in one of the tokenized-asset categories below, and counts
// as money (like USDC) when its coin is in the stablecoins category and not a tokenized asset (gold).
import type { Db } from "./db.ts";
import { pro } from "./onchain.ts";

export const STOCK_CATEGORIES = [
  "tokenized-stock", "xstocks-ecosystem", "bstocks-ecosystem", "prestocks-ecosystem", "ondo-tokenized-assets",
  "remora-markets-tokenized-rstocks", "tokenized-pre-ipo-stocks", "openstock-ecosystem", "commodity-backed-stablecoin",
];

export const STABLE_CATEGORY = "stablecoins";

async function categoryIds(cat: string, into: Set<string>): Promise<void> {
  for (let page = 1; page <= 4; page++) {
    const rows: any[] = await pro("/coins/markets", { vs_currency: "usd", category: cat, per_page: 250, page });
    for (const r of rows) into.add(r.id);
    if (rows.length < 250) break;
  }
}

export async function refreshTokenizedAssets(db: Db, log: (s: string) => void = () => {}): Promise<number> {
  const last = (db.prepare("SELECT MIN(m) m FROM (SELECT MAX(updated_at) m FROM tokens WHERE class='stock' UNION ALL SELECT COALESCE(MAX(updated_at), 0) FROM tokens WHERE class='stable')").get() as any)?.m ?? 0;
  if (Date.now() / 1000 - last < 86_400) return 0;
  const ids = new Set<string>();
  for (const cat of STOCK_CATEGORIES) await categoryIds(cat, ids);
  const stableIds = new Set<string>();
  await categoryIds(STABLE_CATEGORY, stableIds);
  const list: any[] = await pro("/coins/list", { include_platform: true });
  const up = db.prepare(`INSERT INTO tokens (address, symbol, name, class, coingecko_id, updated_at) VALUES (?, ?, ?, 'stock', ?, ?)
    ON CONFLICT(address) DO UPDATE SET class='stock', coingecko_id=excluded.coingecko_id, updated_at=excluded.updated_at`);
  const upStable = db.prepare(`INSERT INTO tokens (address, symbol, name, class, coingecko_id, updated_at) VALUES (?, ?, ?, 'stable', ?, ?)
    ON CONFLICT(address) DO UPDATE SET class='stable', coingecko_id=excluded.coingecko_id, updated_at=excluded.updated_at`);
  let n = 0, nStable = 0;
  const ts = Math.floor(Date.now() / 1000);
  for (const c of list) {
    const mint = c.platforms?.solana;
    if (!mint) continue;
    if (ids.has(c.id)) { up.run(mint, c.symbol?.toUpperCase() ?? null, c.name ?? null, c.id, ts); n++; }
    else if (stableIds.has(c.id)) { upStable.run(mint, c.symbol?.toUpperCase() ?? null, c.name ?? null, c.id, ts); nStable++; }
  }
  log(`tokenized assets: ${ids.size} coins in stock/RWA categories, ${n} with a Solana mint; stablecoins: ${nStable} Solana mints`);
  return n;
}
