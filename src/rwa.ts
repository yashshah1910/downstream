// Classification from CoinGecko's own categories, refreshed at most once a day (~12 calls):
// a Solana mint is "stock" when its coin is in one of the tokenized-asset categories below, and counts
// as money (like USDC) when its coin is in the stablecoins category and not a tokenized asset (gold).
import type { Db } from "./db.ts";
import { pro } from "./onchain.ts";
import { launchpadFromMint } from "./tokens.ts";

export const STOCK_CATEGORIES = [
  "tokenized-stock", "xstocks-ecosystem", "bstocks-ecosystem", "prestocks-ecosystem", "ondo-tokenized-assets",
  "remora-markets-tokenized-rstocks", "tokenized-pre-ipo-stocks", "openstock-ecosystem", "commodity-backed-stablecoin",
];

export const STABLE_CATEGORY = "stablecoins";
/** Coins at least this large on CoinGecko make their Solana mints (often bridged) majors. */
export const MAJOR_MCAP_USD = 1e9;

async function categoryIds(cat: string, into: Set<string>): Promise<void> {
  for (let page = 1; page <= 4; page++) {
    const rows: any[] = await pro("/coins/markets", { vs_currency: "usd", category: cat, per_page: 250, page });
    for (const r of rows) into.add(r.id);
    if (rows.length < 250) break;
  }
}

export async function refreshTokenizedAssets(db: Db, log: (s: string) => void = () => {}, force = false): Promise<number> {
  const last = (db.prepare(`SELECT MIN(m) m FROM (SELECT COALESCE(MAX(updated_at), 0) m FROM tokens WHERE class='stock'
    UNION ALL SELECT COALESCE(MAX(updated_at), 0) FROM tokens WHERE class='stable' UNION ALL SELECT COALESCE(MAX(updated_at), 0) FROM tokens WHERE class='major')`).get() as any)?.m ?? 0;
  if (!force && Date.now() / 1000 - last < 86_400) return 0;
  const ids = new Set<string>();
  for (const cat of STOCK_CATEGORIES) await categoryIds(cat, ids);
  const stableIds = new Set<string>();
  await categoryIds(STABLE_CATEGORY, stableIds);
  const majorIds = new Set<string>();
  const majorNames = new Set<string>(); // "symbol|name" of $1B+ coins, for bridged mints CoinGecko lists apart
  const majorSymbols = new Set<string>();
  for (let page = 1; page <= 2; page++) {
    const rows: any[] = await pro("/coins/markets", { vs_currency: "usd", order: "market_cap_desc", per_page: 250, page });
    for (const r of rows) {
      if ((r.market_cap ?? 0) < MAJOR_MCAP_USD) continue;
      // Dollar-priced coins (tokenized treasuries such as BUIDL or USDY) are money; gold coins are tokenized assets.
      if (r.current_price >= 0.95 && r.current_price <= 1.15 && /usd|dollar|treasur|yield/i.test(`${r.symbol} ${r.name}`)) { stableIds.add(r.id); continue; }
      if (/gold/i.test(r.name ?? "")) { ids.add(r.id); continue; }
      majorIds.add(r.id);
      majorNames.add(`${String(r.symbol).toLowerCase()}|${String(r.name).toLowerCase()}`);
      majorSymbols.add(String(r.symbol).toLowerCase());
    }
    if (rows.length < 250 || (rows.at(-1)?.market_cap ?? 0) < MAJOR_MCAP_USD) break;
  }
  const list: any[] = await pro("/coins/list", { include_platform: true });
  const up = db.prepare(`INSERT INTO tokens (address, symbol, name, class, coingecko_id, updated_at) VALUES (?, ?, ?, 'stock', ?, ?)
    ON CONFLICT(address) DO UPDATE SET class='stock', coingecko_id=excluded.coingecko_id, updated_at=excluded.updated_at`);
  const upStable = db.prepare(`INSERT INTO tokens (address, symbol, name, class, coingecko_id, updated_at) VALUES (?, ?, ?, 'stable', ?, ?)
    ON CONFLICT(address) DO UPDATE SET class='stable', coingecko_id=excluded.coingecko_id, updated_at=excluded.updated_at`);
  const upMajor = db.prepare(`INSERT INTO tokens (address, symbol, name, class, coingecko_id, updated_at) VALUES (?, ?, ?, 'major', ?, ?)
    ON CONFLICT(address) DO UPDATE SET class='major', coingecko_id=excluded.coingecko_id, updated_at=excluded.updated_at`);
  let n = 0, nStable = 0, nMajor = 0;
  const ts = Math.floor(Date.now() / 1000);
  for (const c of list) {
    const mint = c.platforms?.solana;
    if (!mint) continue;
    if (ids.has(c.id)) { up.run(mint, c.symbol?.toUpperCase() ?? null, c.name ?? null, c.id, ts); n++; }
    else if (stableIds.has(c.id)) { upStable.run(mint, c.symbol?.toUpperCase() ?? null, c.name ?? null, c.id, ts); nStable++; }
    else if (majorIds.has(c.id)) { upMajor.run(mint, c.symbol?.toUpperCase() ?? null, c.name ?? null, c.id, ts); nMajor++; }
  }
  // Bridged copies of $1B+ coins (ZEC on Solana) carry the same symbol and name but no platform link.
  // Copycat memecoins do too, so a match also needs no launchpad mint suffix and a pool FDV of $10M+.
  // Name matches are redone from scratch each refresh (they carry no coingecko_id).
  db.prepare("UPDATE tokens SET class=NULL WHERE class='major' AND coingecko_id IS NULL").run();
  const unclassed = db.prepare("SELECT address, symbol, name, fdv_usd FROM tokens WHERE class IS NULL AND symbol IS NOT NULL AND name IS NOT NULL").all() as any[];
  const setMajor = db.prepare("UPDATE tokens SET class='major', updated_at=? WHERE address=?");
  for (const t of unclassed) {
    if (launchpadFromMint(t.address) || !((t.fdv_usd ?? 0) >= 1e7)) continue;
    const sy = t.symbol.toLowerCase(), nm = t.name.toLowerCase();
    if (majorNames.has(`${sy}|${nm}`)) { setMajor.run(ts, t.address); nMajor++; }
  }
  // Wrapped copies ("wNEAR", "Wrapped NEAR fungible token") match on the unwrapped symbol alone.
  for (const t of unclassed) {
    if (launchpadFromMint(t.address)) continue;
    const m = /^w(.+)$/i.exec(t.symbol), sym = m?.[1].toLowerCase();
    if (sym && majorSymbols.has(sym) && new RegExp(`^wrapped ${sym.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(t.name)) { setMajor.run(ts, t.address); nMajor++; }
  }
  log(`tokenized assets: ${ids.size} coins in stock/RWA categories, ${n} with a Solana mint; stablecoins: ${nStable} Solana mints; $1B+ coins: ${nMajor} Solana mints`);
  return n;
}
