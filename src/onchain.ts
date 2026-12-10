// Client for CoinGecko's onchain (GeckoTerminal) data.
// - With COINGECKO_API_KEY: CoinGecko Pro API (/api/v3/onchain/...), Analyst endpoints enabled.
// - Without: the public GeckoTerminal API (same JSON:API shapes, lower rate limit, no wallet endpoints).
import { config, hasProKey } from "./config.ts";
import { getJson, RateLimiter } from "./http.ts";

const PRO_ROOT = config.cgBase;
const PRO_BASE = `${PRO_ROOT}/onchain`;
const GT_BASE = "https://api.geckoterminal.com/api/v2";

export const proLimiter = new RateLimiter(config.cgRpm);
export const gtLimiter = new RateLimiter(config.gtRpm);

export interface TradeAttrs {
  pool_address?: string;
  pool_dex?: string;
  block_number: number;
  block_timestamp: string;
  tx_hash: string;
  tx_from_address: string;
  kind: string;
  from_token_address: string;
  to_token_address: string;
  from_token_amount: string;
  to_token_amount: string;
  volume_in_usd: string;
  is_anomalous?: boolean;
}
export interface Resource<A> {
  id: string;
  type: string;
  attributes: A;
  relationships?: Record<string, { data: { id: string; type: string } | null }>;
}
export interface Doc<A> {
  data: Resource<A>[];
  included?: Resource<any>[];
  meta?: { next_cursor?: string | null };
}

function onchain<T>(path: string, params: Record<string, string | number | boolean | undefined> = {}): Promise<T> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, String(v));
  const q = qs.toString() ? `?${qs}` : "";
  if (hasProKey()) return getJson<T>(`${PRO_BASE}${path}${q}`, proLimiter, { [config.cgKeyHeader]: config.cgKey });
  return getJson<T>(`${GT_BASE}${path}${q}`, gtLimiter);
}

export function pro<T>(path: string, params: Record<string, string | number | boolean | undefined> = {}): Promise<T> {
  if (!hasProKey()) throw new Error("This endpoint needs a paid CoinGecko key (Analyst plan): COINGECKO_API_KEY in .env, with COINGECKO_BASE_URL on the pro-api host");
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") qs.set(k, String(v));
  const q = qs.toString() ? `?${qs}` : "";
  return getJson<T>(`${PRO_ROOT}${path}${q}`, proLimiter, { [config.cgKeyHeader]: config.cgKey });
}

export const NET = "solana";

export const api = {
  topPools: (page: number) =>
    onchain<Doc<any>>(`/networks/${NET}/pools`, { page, sort: "h24_volume_usd_desc", include: "base_token,quote_token,dex" }),
  trendingPools: (page: number) =>
    onchain<Doc<any>>(`/networks/${NET}/trending_pools`, { page, include: "base_token,quote_token,dex" }),
  newPools: (page: number) => onchain<Doc<any>>(`/networks/${NET}/new_pools`, { page, include: "base_token,quote_token,dex" }),
  poolTrades: (pool: string, minUsd: number) =>
    onchain<Doc<TradeAttrs>>(`/networks/${NET}/pools/${pool}/trades`, { trade_volume_in_usd_greater_than: minUsd }),
  tokensMulti: (addrs: string[]) => onchain<Doc<any>>(`/networks/${NET}/tokens/multi/${addrs.join(",")}`),
  tokenInfo: (addr: string) => onchain<{ data: Resource<any> }>(`/networks/${NET}/tokens/${addr}/info`),
  // Analyst-plan endpoints (Pro key only)
  walletTrades: (wallet: string, from: string, to: string, cursor?: string) =>
    pro<Doc<TradeAttrs>>(`/onchain/networks/${NET}/wallets/${wallet}/trades`, { from, to, per_page: 300, cursor }),
  tokenTradesRange: (token: string, from: string, to: string, cursor?: string) =>
    pro<Doc<TradeAttrs>>(`/onchain/networks/${NET}/tokens/${token}/trades/range`, { from, to, cursor }),
  poolTradesRange: (pool: string, from: string, to: string, minUsd: number, cursor?: string) =>
    pro<Doc<TradeAttrs>>(`/onchain/networks/${NET}/pools/${pool}/trades/range`, { from, to, trade_volume_in_usd_greater_than: minUsd, per_page: 300, cursor }),
  topTraders: (token: string) =>
    pro<any>(`/onchain/networks/${NET}/tokens/${token}/top_traders`, { traders: 50, sort: "total_sell_usd_desc", include_address_label: true }),
  megafilter: (params: Record<string, string | number | boolean>) => pro<Doc<any>>(`/onchain/pools/megafilter`, params),
};
