// Token classes used by the index. Kept small and explicit so the method note can list them.

export const SOL = "So11111111111111111111111111111111111111112";

/** Assets that count as "money", not a destination: SOL and USD stablecoins. */
export const QUOTE: Record<string, string> = {
  [SOL]: "SOL",
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT",
  USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB: "USD1",
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo": "PYUSD",
  "2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH": "USDG",
  USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA: "USDS",
  "9zNQRsGLjNKwCUU5Gq5LR8beUCPzQMVMqKAi3SSZh54u": "FDUSD",
};

/** Liquid staking tokens: treated as SOL-equivalent "parking", not a long-tail destination. */
export const LST: Record<string, string> = {
  J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: "JitoSOL",
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: "mSOL",
  bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1: "bSOL",
  jupSoLaHXQiZZTSfEWMTRRgpnyFm8f6sZdosWBjx93v: "JupSOL",
  "5oVNBeEEQvYi1cX3ir8Dx5n1P7pdxydbGF2X4TxVusJm": "INF",
  he1iusmfkpAdwvxLNGV8Y1iSbj4rUy6yMhEA3fotn9A: "hSOL",
  BNso1VUJnh4zcfpZa6986Ea66P6TCp59hvtNJ8b1X85: "BNSOL",
};

/** Established large caps: a destination class of their own ("majors"). */
export const MAJOR: Record<string, string> = {
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: "JUP",
  jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL: "JTO",
  HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3: "PYTH",
  "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R": "RAY",
  orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE: "ORCA",
  "85VBFQZC9TZkfaptBWjvUw7YbZjy52A6mjtPGjstQAmQ": "W",
  "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh": "WBTC",
  cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij: "cbBTC",
  "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs": "WETH",
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: "BONK",
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: "WIF",
  "27G8MtK7VtTcCHkpASjSDdkWWYfoqT6ggEuKidVJidD4": "JLP",
  HNTZwNyiE3idHp76ki22UXeLX9eFyUQ3Pz2T5XYybk5Z: "HNT",
  rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof: "RENDER",
  TNSRxcUxoT9xBG3de7PiJyTDYu7kskLqcpddxnEJAS6: "TNSR",
  KMNo3nJsBXfcpJTVhZcXLW7RmTwTt4GVFE7suUBo9sS: "KMNO",
  METAewgxyPbgwsseH8T16a39CQ5VyVxZi9zXiDPY18m: "MPLX",
  DriFtupJYLTosbwoN8koMbEYSx54aFAVLddWsbksjwg7: "DRIFT",
  SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3: "SKR",
  pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn: "PUMP", // pump.fun platform token; also a quote asset in PumpSwap pools
};

/** GeckoTerminal DEX ids that are launchpads (bonding curves or launch pools). */
export const LAUNCHPAD_DEX: Record<string, string> = {
  "pump-fun": "pump.fun",
  pumpswap: "pump.fun", // graduated pump.fun tokens trade on PumpSwap
  "letsbonk-fun": "bonk.fun",
  "bags-fm": "Bags",
  "meteora-dbc": "Meteora DBC",
  "raydium-launchlab": "LaunchLab",
  "boop-fun": "boop.fun",
  moonit: "Moonit",
  moonshot: "Moonit",
  "daos-fun": "daos.fun",
  "virtuals-solana": "Virtuals",
  heaven: "Heaven",
  wavebreak: "Wavebreak",
  "token-mill": "Token Mill",
  "clanker-solana": "Clanker",
  "printr-v2": "Printr",
  memefun: "memefun",
  stonkfun: "stonk.fun",
  "easya-kickstart": "Kickstart",
  zora: "Zora",
  metadao: "MetaDAO",
};

export type TokenClass = "quote" | "lst" | "major" | "stock" | "longtail";

export interface TokenMeta {
  symbol?: string | null;
  name?: string | null;
  fdvUsd?: number | null;
  isStock?: boolean;
  /** In CoinGecko's stablecoins category: counts as money, like USDC. */
  isStable?: boolean;
  /** The Solana mint of a coin worth $1B+ on CoinGecko (bridged ZEC, for example): a major whatever its pool FDV. */
  isMajor?: boolean;
}

// Issuers put their name on every mint: "NVIDIA xStock" (Backed), "Anthropic - Backpack Securities", "… PreStocks",
// "… Ondo Global Markets". CoinGecko's categories miss some newly listed ones (Backpack's ANT, MU, MSFT on 11 Dec).
// The issuer must close the name in its own format ("X xStock", "X - Backpack Securities", "X (Backpack Securities)",
// "X PreStocks"), so "Gold Backed Token" or "xStock killer" do not qualify. A launchpad mint (…pump, …bonk) is
// never a stock, whatever it calls itself. Names are self-declared: a non-launchpad copycat could still pass.
const STOCK_NAME = /(\sxstock|\s(-\s|\()backpack securities\)?|\sprestocks?|\bondo global markets\)?|\btokenized stock)$/i;

export function classify(addr: string, meta?: TokenMeta): TokenClass {
  if (QUOTE[addr]) return "quote";
  if (meta?.isStable && !meta.isStock) return "quote";
  if (LST[addr]) return "lst";
  if (MAJOR[addr] || meta?.isMajor) return "major";
  if (meta?.isStock) return "stock";
  if (meta?.name && STOCK_NAME.test(meta.name) && !launchpadFromMint(addr)) return "stock";
  // Pool FDV never makes a major: it is cheap to inflate on a thin float (one "UNITED GOLD RESERVE"
  // pump.fun mint showed $1.2B), and it moves after the fact, which would reclassify past days.
  return "longtail";
}

/** Launchpad of origin, inferred from the mint suffix (vanity) when no pool info is present. */
export function launchpadFromMint(addr: string): string | null {
  if (addr.endsWith("pump")) return "pump.fun";
  if (addr.endsWith("bonk")) return "bonk.fun";
  if (addr.endsWith("BAGS")) return "Bags";
  if (addr.endsWith("moon")) return "Moonit";
  if (addr.endsWith("boop")) return "boop.fun";
  return null;
}
