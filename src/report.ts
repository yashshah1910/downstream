// Turns a day snapshot into a short research note (Markdown) and an X thread.
// Template-based on purpose: every sentence is filled from numbers in the snapshot, nothing is invented.
import type { DaySnapshot } from "./build.ts";

const usd = (v: number): string => {
  const a = Math.abs(v);
  if (a >= 1e6) return `$${(v / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`;
  if (a >= 1e3) return `$${(v / 1e3).toFixed(a >= 1e4 ? 0 : 1)}k`;
  return `$${Math.round(v)}`;
};
const pct = (v: number, d = 0): string => `${(v * 100).toFixed(d)}%`;
const mins = (m: number | null): string => (m == null ? "n/a" : m < 90 ? `${Math.round(m)} min` : `${(m / 60).toFixed(1)} h`);
const dayLabel = (d: string): string => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export function symbolOf(s: DaySnapshot, addr: string): string {
  return s.tokens[addr]?.symbol ?? `${addr.slice(0, 4)}…${addr.slice(-4)}`;
}

export interface Note { markdown: string; thread: string[]; }

export function writeNote(s: DaySnapshot, prev?: { retention: number } | null): Note {
  const r = s.rates, c = s.coverage;
  const sym = (a: string) => symbolOf(s, a);
  const status = s.final ? "" : " (provisional: the 24-hour window is still open for some exits)";
  const ci = r.retentionCI ? ` (95% interval ${pct(r.retentionCI[0])}–${pct(r.retentionCI[1])})` : "";
  const delta = prev ? ` That is ${Math.abs(r.retention - prev.retention) < 0.005 ? "unchanged" : `${r.retention > prev.retention ? "up" : "down"} ${Math.abs((r.retention - prev.retention) * 100).toFixed(1)} points`} from the day before.` : "";
  const m = s.magnets[0], f = s.feeders[0], p = s.pairs[0];
  const [win, loss] = s.winnersLosers;
  const stock = s.stocks.top[0];

  const lines: string[] = [];
  lines.push(`# Where Solana's exit money went on ${dayLabel(s.day)}${status}`);
  lines.push("");
  lines.push(`Sellers took **${usd(c.exitUsdWeighted)}** out of long-tail Solana tokens. Within 24 hours, **${pct(r.retention)}** of it was back in long-tail tokens${ci}.${delta}`);
  lines.push("");
  lines.push(`- Into any token: ${pct(r.redeployed)}. Majors ${pct(r.byClass.major)}, tokenized stocks and gold ${pct(r.byClass.stock, 1)}, liquid staking ${pct(r.byClass.lst, 1)}.`);
  lines.push(`- Not redeployed onchain within 24 hours: ${pct(r.notRedeployed)}.`);
  lines.push(`- Median time from a sale to the next long-tail buy: ${mins(s.reload.medianMinutes)}. Within one hour, ${pct(r.byLag.find((l) => l.within === "1h")?.retention ?? 0)} was already back.`);
  if (m) lines.push(`- Strongest magnet: **${sym(m.token)}**, ${usd(m.usd)} from ${m.wallets} followed wallets who had sold ${m.sources} different tokens.`);
  if (f) lines.push(`- Most-sold token: **${sym(f.token)}**, ${usd(f.exitUsd)} of exits; ${pct(f.retention)} went back into long-tail tokens${f.topDest ? `, most of it into ${sym(f.topDest)}` : ""}.`);
  if (p) lines.push(`- Biggest single flow: ${sym(p.src)} → ${sym(p.dst)}, ${usd(p.usd)} across ${p.wallets} wallet${p.wallets === 1 ? "" : "s"} (evidence: [sell](https://solscan.io/tx/${p.example.sellTx}), [buy](https://solscan.io/tx/${p.example.buyTx})).`);
  if (win && loss && win.lots >= 20 && loss.lots >= 20) lines.push(`- Sellers at a profit put ${pct(win.retention)} back into long-tail tokens; sellers at a loss ${pct(loss.retention)}.`);
  if (stock) lines.push(`- Memecoins → tokenized stocks: ${pct(s.stocks.share, 2)} of exit money, led by ${sym(stock.token)} (${usd(stock.usd)}).`);
  lines.push("");
  lines.push(`**Coverage.** ${c.wallets.toLocaleString("en")} sellers followed through their full trade history, weighted to stand for ${Math.round(c.walletsWeighted).toLocaleString("en")} of the ${s.tape.sellers.toLocaleString("en")} long-tail sellers seen on the pool tape; ${s.tape.bots.toLocaleString("en")} automated wallets set aside.` +
    (s.verification?.checked ? ` ${s.verification.ok} of ${s.verification.checked} sampled sell→buy links re-checked on Solana.` : ""));
  lines.push("");
  lines.push(`Method: FIFO proceeds tagging over each wallet's trades, 24-hour window. Data: CoinGecko API onchain trades.`);

  const thread: string[] = [];
  thread.push(`Where did Solana's exit money go on ${dayLabel(s.day)}?\n\nSellers took ${usd(c.exitUsdWeighted)} out of long-tail tokens. Within 24h, ${pct(r.retention)} was back in long-tail tokens.${s.final ? "" : " (provisional)"}\n\nWe followed the wallets. 🧵`);
  thread.push(`How fast: the median seller who reloaded did it in ${mins(s.reload.medianMinutes)}.\n\nInto majors: ${pct(r.byClass.major)}. Into tokenized stocks: ${pct(r.byClass.stock, 1)}. Not redeployed onchain: ${pct(r.notRedeployed)}.`);
  if (m) thread.push(`Strongest magnet: $${sym(m.token)}, pulling ${usd(m.usd)} of other tokens' exit money from ${m.wallets} wallets that had sold ${m.sources} different tokens.`);
  if (win && loss && win.lots >= 20 && loss.lots >= 20) thread.push(`Winners vs losers: sellers at a profit put ${pct(win.retention)} back into the trenches, sellers at a loss ${pct(loss.retention)}.`);
  thread.push(`Built on @coingecko_api onchain trades: every edge is a real Solana sell and buy by the same wallet${s.verification?.checked ? `, and ${s.verification.ok}/${s.verification.checked} sampled edges were re-checked onchain` : ""}. Method and open data in the repo. @superteam`);
  return { markdown: lines.join("\n") + "\n", thread: thread.map((t) => (t.length <= 280 ? t : t.slice(0, 277) + "…")) };
}
