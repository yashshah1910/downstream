// Loads settings from the environment and an optional gitignored .env file.
// Values are never logged.
import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function loadDotEnv(): Record<string, string> {
  const path = resolve(ROOT, ".env");
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    out[key] = val;
  }
  return out;
}

const fileEnv = loadDotEnv();
const get = (k: string): string => (process.env[k] ?? fileEnv[k] ?? "").trim();

const cgBase = (get("COINGECKO_BASE_URL") || "https://pro-api.coingecko.com/api/v3").replace(/\/+$/, "");
const cgIsPro = (() => { try { return new URL(cgBase).hostname.startsWith("pro-api."); } catch { return false; } })();

export const config = {
  cgKey: get("COINGECKO_API_KEY"),
  /** CoinGecko REST base, e.g. https://pro-api.coingecko.com/api/v3 (Pro/Analyst) or https://api.coingecko.com/api/v3 (Demo). */
  cgBase,
  /** A pro-api host means a paid key: send x-cg-pro-api-key. Anything else is a Demo key. */
  cgIsPro,
  cgKeyHeader: cgIsPro ? "x-cg-pro-api-key" : "x-cg-demo-api-key",
  rpcUrl: get("SOLANA_RPC_URL") || "https://api.mainnet-beta.solana.com",
  cgRpm: Number(get("CG_RPM") || 400),
  gtRpm: Number(get("GT_RPM") || 25),
  /** Pool-tape polls per minute with a Pro key (the 500k/month budget is shared with wallet follow-ups). */
  tapeRpm: Number(get("TAPE_RPM") || 15),
  /** Wallet follow-up calls per minute. */
  followRpm: Number(get("FOLLOW_RPM") || 40),
  dbPath: resolve(ROOT, get("DOWNSTREAM_DB") || "data/downstream.sqlite"),
  /** Smallest trade (USD) the pool tape keeps. Dust and spam below this is ignored. */
  minTradeUsd: Number(get("MIN_TRADE_USD") || 25),
  /** Pools in the monitored universe. */
  universeSize: Number(get("UNIVERSE_SIZE") || 120),
};

/** The Analyst-plan endpoints (wallet trades, trades/range) need a paid key on the pro-api host. */
export const hasProKey = (): boolean => config.cgKey.length > 0 && config.cgIsPro;
