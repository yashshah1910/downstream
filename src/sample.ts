// Seller sampling. Sellers are found on the pool tape, then a stratified, deterministic sample of them is
// followed through their full wallet history. Every followed wallet carries a weight 1/p so the index
// estimates what all tape sellers did (Horvitz-Thompson), not just the sample.
import { createHash } from "node:crypto";

/** Upper bounds (USD of long-tail exits seen on the tape that day) and inclusion probabilities. */
export const STRATA = [
  { name: "<$250", max: 250, p: 0.15 },
  { name: "$250-2.5k", max: 2_500, p: 0.5 },
  { name: "$2.5k-25k", max: 25_000, p: 1 },
  { name: ">$25k", max: Infinity, p: 1 },
] as const;

export function stratumOf(exitUsd: number): number {
  return STRATA.findIndex((s) => exitUsd < s.max);
}

/** Uniform in [0,1), fixed for a (wallet, day) so selection is reproducible and monotone in stratum. */
export function unitHash(wallet: string, day: string): number {
  const h = createHash("sha256").update(`${wallet}|${day}`).digest();
  return h.readUInt32BE(0) / 2 ** 32;
}

export function inclusionP(exitUsd: number): number {
  return STRATA[stratumOf(exitUsd)].p;
}

export function isSampled(wallet: string, day: string, exitUsd: number): boolean {
  return unitHash(wallet, day) < inclusionP(exitUsd);
}
