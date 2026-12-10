// Tokenized-asset classification from CoinGecko's own categories: a destination is "stock" when its
// Solana mint belongs to a coin in one of these categories. Refreshed at most once a day (~10 calls).
import type { Db } from "./db.ts";
import { pro } from "./onchain.ts";

export const STOCK_CATEGORIES = [
  "tokenized-stock", "xstocks-ecosystem", "bstocks-ecosystem", "prestocks-ecosystem", "ondo-tokenized-assets",
  "remora-markets-tokenized-rstocks", "tokenized-pre-ipo-stocks", "openstock-ecosystem", "commodity-backed-stablecoin",
];

export async function refreshTokenizedAssets(db: Db, log: (s: string) => void = () => {}): Promise<number> {
  const last = (db.prepare("SELECT MAX(updated_at) m FROM tokens WHERE class='stock'").get() as any)?.m ?? 0;
  if (Date.now() / 1000 - last < 86_400) return 0;
  const ids = new Set<string>();
  for (const cat of STOCK_CATEGORIES) {
    for (let page = 1; page <= 4; page++) {
      const rows: any[] = await pro("/coins/markets", { vs_currency: "usd", category: cat, per_page: 250, page });
      for (const r of rows) ids.add(r.id);
      if (rows.length < 250) break;
    }
  }
  const list: any[] = await pro("/coins/list", { include_platform: true });
  const up = db.prepare(`INSERT INTO tokens (address, symbol, name, class, coingecko_id, updated_at) VALUES (?, ?, ?, 'stock', ?, ?)
    ON CONFLICT(address) DO UPDATE SET class='stock', coingecko_id=excluded.coingecko_id, updated_at=excluded.updated_at`);
  let n = 0;
  const ts = Math.floor(Date.now() / 1000);
  for (const c of list) {
    const mint = c.platforms?.solana;
    if (!mint || !ids.has(c.id)) continue;
    up.run(mint, c.symbol?.toUpperCase() ?? null, c.name ?? null, c.id, ts);
    n++;
  }
  log(`tokenized assets: ${ids.size} coins in stock/RWA categories, ${n} with a Solana mint`);
  return n;
}
