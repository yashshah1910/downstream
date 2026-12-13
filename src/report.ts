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

/** Symbol for a mint; when two of the day's mints share a symbol (Punch and PUNCH), a mint prefix tells them apart, as on the dashboard. */
export function symbolOf(s: DaySnapshot, addr: string): string {
  const own = s.tokens[addr]?.symbol;
  if (!own) return `${addr.slice(0, 4)}…${addr.slice(-4)}`;
  const k = own.toLowerCase();
  const shared = Object.entries(s.tokens).some(([a, t]) => a !== addr && t.symbol?.toLowerCase() === k);
  return shared ? `${own} (${addr.slice(0, 4)}…)` : own;
}

export interface Note { markdown: string; thread: string[]; }

/** Share of sampled sellers that must be followed before a day's dollar total is stated. */
export const DOLLAR_HEADLINE_MIN_FOLLOW = 0.9;
/** Wallets each group needs before winners and losers are compared. */
export const WINLOSE_MIN_WALLETS = 10;

export function showDollars(s: DaySnapshot): boolean {
  return (s.sampling.followRate ?? 0) >= DOLLAR_HEADLINE_MIN_FOLLOW;
}

/** Length as X counts it: most Latin text and punctuation weigh 1, everything else (emoji, CJK) weighs 2. */
export function xLength(t: string): number {
  let n = 0;
  for (const ch of t) {
    const c = ch.codePointAt(0)!;
    n += c <= 4351 || (c >= 8192 && c <= 8205) || (c >= 8208 && c <= 8223) || (c >= 8242 && c <= 8247) ? 1 : 2;
  }
  return n;
}

/** Cut a tweet to fit 280 as X counts it, at a word boundary. */
function fitTweet(t: string): string {
  if (xLength(t) <= 280) return t;
  let out = "";
  for (const w of t.split(/(?<=\s)/)) { if (xLength(out + w) > 278) break; out += w; }
  return out.trimEnd() + "…";
}

export interface PrevDay { day?: string; retention: number; horizonHours?: number; final?: boolean; retByLag?: Record<string, number>;
  retentionCI?: [number, number]; mix?: Record<string, number>; botCuts?: Record<string, number> }

/**
 * The day-on-day change at every follow-up bot pace both days share. The bot line moves retention more than
 * sampling does, so a change is only called a direction when it has the same sign at every pace.
 */
export function paceChanges(cuts: { perDay: number; retention: number }[], prev?: Record<string, number>): { text: string; robust: boolean } | null {
  const both = cuts.filter((c) => prev?.[c.perDay] != null).sort((a, b) => a.perDay - b.perDay);
  if (both.length < 2 || !prev) return null;
  const d = both.map((c) => (c.retention - prev[c.perDay]) * 100);
  const signed = (x: number) => `${x >= 0.05 ? "+" : x <= -0.05 ? "−" : "±"}${Math.abs(x).toFixed(1)}`;
  const robust = d.every((x) => x <= -0.5) || d.every((x) => x >= 0.5);
  const paces = both.map((c) => c.perDay);
  const text = ` Marking wallets as bots at ${paces.slice(0, -1).join(", ")} or ${paces.at(-1)} trades a day, the change is ${d.map(signed).join(", ")} points: ${robust ? `${d[0] < 0 ? "down" : "up"} under every bot line` : "its direction depends on where the bot line is drawn"}.`;
  return { text, robust };
}

/**
 * Retention re-weighted to another day's seller mix: each activity group's retention, weighted by that day's
 * exit-dollar shares. Casual sellers retain far less than busy ones, so a day-on-day move can be a change in who
 * sold rather than in how sellers behaved. Null unless both days have every group.
 */
export function mixStandardised(groups: { group: string; retention: number; exitUsd: number }[], mix?: Record<string, number>): number | null {
  if (!mix || !groups.length) return null;
  const keys = Object.keys(mix);
  if (keys.length !== groups.length || !groups.every((g) => g.group in mix)) return null;
  return groups.reduce((a, g) => a + mix[g.group] * g.retention, 0);
}

/** Half-width of a 95% interval on the difference of two days' retention, from each day's sampling interval. */
export function diffHalfWidth(a?: [number, number] | null, b?: [number, number] | null): number | null {
  if (!a || !b) return null;
  return Math.sqrt(((a[1] - a[0]) / 2) ** 2 + ((b[1] - b[0]) / 2) ** 2);
}

/**
 * How a reading compares with the previous final day, like for like. A final day is compared at 24 hours. A
 * provisional day read at a shorter window is compared with the previous day's reading at that same window, and
 * the caveat says how far the final figure has moved in replays; one read at 24 hours over part of its exits has
 * landed on either side of the final figure in replays. Shared by the note and (in the same words) the dashboard.
 */
export function comparison(s: DaySnapshot, prev?: PrevDay | null): { delta: string; caveat: string } {
  const r = s.rates, h = r.horizonHours ?? 24;
  const prevAt = prev && prev.final !== false ? (h === 24 ? prev.retention : prev.retByLag?.[`${h}h`]) : undefined;
  const label = prev?.day ? dayLabel(prev.day).replace(/ \d{4}$/, "") : "the day before";
  const move = (a: number, b: number) => Math.abs(a - b) < 0.005 ? "unchanged" : `${a > b ? "up" : "down"} ${Math.abs((a - b) * 100).toFixed(1)} points`;
  const sp = s.sensitivity.samePools;
  const frame = prevAt != null && sp && sp.day === prev?.day && h === 24
    ? ` Held to ${label}'s ${sp.pools} pools, it reads ${pct(sp.retention)}: ${move(sp.retention, prevAt)} on the same frame.`
    : "";
  const hw = h === 24 ? diffHalfWidth(r.retentionCI, prev?.retentionCI) : null;
  const band = hw != null ? ` (±${(hw * 100).toFixed(1)} from sampling)` : "";
  const std = h === 24 && prevAt != null ? mixStandardised(s.byActivity, prev?.mix) : null;
  const mixLine = std != null ? ` With ${label}'s mix of casual and busy sellers, it reads ${pct(std)}: ${move(std, prevAt!)}.` : "";
  const pace = h === 24 && prevAt != null ? paceChanges(s.sensitivity.botCutoffs ?? [], prev?.botCuts)?.text ?? "" : "";
  if (s.final) return { delta: prevAt != null ? ` That is ${move(r.retention, prevAt)} from the day before${band}.${frame}${mixLine}${pace}` : "", caveat: "" };
  if (h === 24) return { delta: "", caveat: " In replays of final days, readings at 24 hours over part of a day's exits have landed from about 3 points below to 5 points above the final figure." };
  if (prevAt == null) return { delta: "", caveat: ` The 24-hour figure is usually higher than a ${h}-hour one.` };
  return {
    delta: ` At the same ${h}-hour window that is ${move(r.retention, prevAt)} from ${label}.`,
    caveat: ` The 24-hour figure is usually higher: ${label} read ${pct(prevAt)} at ${h} hours and ${pct(prev!.retention)} at 24.`,
  };
}

export function writeNote(s: DaySnapshot, prev?: PrevDay | null): Note {
  const r = s.rates, c = s.coverage;
  const sym = (a: string) => symbolOf(s, a);
  const status = s.final ? "" : " (provisional: the 24-hour window is still open for some exits)";
  const seenTo = s.observedThrough ? `${dayLabel(new Date(s.observedThrough * 1000).toISOString().slice(0, 10)).replace(/ \d{4}$/, "")} ${new Date(s.observedThrough * 1000).toISOString().slice(11, 16)}` : null;
  const h = r.horizonHours ?? 24;
  const within = h === 24 ? "Within 24 hours" : h === 1 ? "Within an hour" : `Within ${h} hours`;
  const cmp = comparison(s, prev);
  const horizonNote = s.final ? "" : ` (provisional: measured over exits followed for at least ${h === 1 ? "an hour" : `${h} hours`}, ${pct(r.horizonCoverage ?? 0)} of exit dollars; trades seen to ${seenTo ?? "now"} UTC.${cmp.caveat})`;
  const cuts = s.sensitivity.botCutoffs.map((b) => b.retention);
  // The bot definition moves retention more than sampling does, so its range leads.
  const pace = cuts.length > 1 ? `${pct(Math.min(...cuts))}–${pct(Math.max(...cuts))} depending on how many trades a day mark a wallet as a bot` : "";
  const ci = r.retentionCI ? ` (${pace ? `${pace}; ` : ""}95% interval ${pct(r.retentionCI[0])}–${pct(r.retentionCI[1])} from sampling alone)` : "";
  const delta = cmp.delta;
  const m = s.magnets[0], f = s.feeders[0], p = s.pairs[0];
  const [win, loss] = s.winnersLosers;
  const winLose = win && loss && win.wallets >= WINLOSE_MIN_WALLETS && loss.wallets >= WINLOSE_MIN_WALLETS;
  const stock = s.stocks.top[0];
  const range = s.sensitivity.retentionRange;
  const botShare = s.tape.exitUsd ? s.tape.botExitUsd / s.tape.exitUsd : 0;
  const ciOf = (x: [number, number] | null | undefined) => (x ? ` (${pct(x[0])}–${pct(x[1])})` : "");
  // Weighted dollars are estimates until 90% of sampled sellers are examined: marked "~", as on the dashboard.
  const est = (v: number) => (showDollars(s) ? "" : "~") + usd(v);
  // Paired by wallet (one wallet can sell at a profit and at a loss), so the difference has its own interval.
  const dci = s.winLoseDiffCI;
  const apart = winLose && dci && (dci[0] > 0 || dci[1] < 0);
  const pts = (a: number, b: number) => `${(a * 100).toFixed(1)}–${(b * 100).toFixed(1)} points`;
  const diffNote = !dci ? "" : dci[1] < 0 ? ` (at a loss higher by ${pts(-dci[1], -dci[0])}, paired 95% interval)`
    : dci[0] > 0 ? ` (at a profit higher by ${pts(dci[0], dci[1])}, paired 95% interval)` : "";
  // Who the headline is about: sellers found on the monitored pools (their exits count in any pool).
  const onPools = s.source?.pools ? `Solana's ${s.source.pools} busiest long-tail pools` : "Solana's busiest long-tail pools";
  const parkedWord = h < 24 ? "not yet moved on from a pool's quote asset" : "parked in a pool's quote asset";

  const lines: string[] = [];
  lines.push(`# Where Solana's exit money went on ${dayLabel(s.day)}${status}`);
  lines.push("");
  lines.push(showDollars(s)
    ? `Non-bot sellers on ${onPools} took **${usd(c.exitUsdWeighted)}** out of long-tail tokens. ${within}, **${pct(r.retention)}** of it was back in long-tail tokens${ci}${horizonNote}.${delta}`
    : `${within}, **${pct(r.retention)}** of the money non-bot sellers on ${onPools} took out of long-tail tokens was back in long-tail tokens${ci}${horizonNote}; **${pct(r.byClass.longtail)}** in a different one.${delta}`);
  lines.push("");
  if (s.final) lines.push(range[1] - range[0] < 0.005
    ? `- Matching sales to buys oldest-first or newest-first gives the same ${pct(range[0])}.`
    : `- Matching sales to buys oldest-first or newest-first gives ${pct(range[0])}–${pct(range[1])}.`);
  lines.push(`- Bought any token: ${pct(r.redeployed)}. Majors ${pct(r.byClass.major)}, tokenized stocks and gold ${pct(r.byClass.stock, 1)}, liquid staking ${pct(r.byClass.lst, 1)}.`);
  if ((r.inTransit ?? 0) > 0.005) lines.push(h < 24
    ? `- Still in the pool's quote asset (a non-money quote such as WBTC or a tokenized stock) ${within.toLowerCase()}, not yet moved on: ${pct(r.inTransit)}.`
    : `- Parked in the pool's quote asset (a non-money quote such as WBTC or a tokenized stock) for the whole window, with no onward trade CoinGecko indexed: ${pct(r.inTransit)}.`);
  lines.push(`- Not redeployed onchain ${within.toLowerCase()}: ${pct(r.notRedeployed)}.`);
  const censored = h < 24 ? ` (counting only reloads ${within.toLowerCase()})` : "";
  lines.push(`- Median time from a sale to the next long-tail buy: ${mins(s.reload.medianMinutes)}${censored}. Within one hour, ${pct(r.byLag.find((l) => l.within === "1h")?.retention ?? 0)} was already back.`);
  if (m) lines.push(`- Strongest magnet: **${sym(m.token)}**, ${est(m.usd)} from ${m.wallets} followed wallets who had sold ${m.sources} different tokens.`);
  if (f) lines.push(`- Most-sold token: **${sym(f.token)}**, ${est(f.exitUsd)} of exits; ${pct(Math.max(0, f.retention - (f.rebuy ?? 0)))} went into other long-tail tokens${f.topDest && f.retention - (f.rebuy ?? 0) >= 0.01 ? ` (the largest share into ${sym(f.topDest)})` : ""} and ${pct(f.rebuy ?? 0)} back into ${sym(f.token)} itself${(f.rebuy ?? 0) >= 0.8 ? ", which is churn more than an exit" : ""}.`);
  const act = (s.byActivity ?? []).filter((g) => g.wallets >= 10);
  if (act.length >= 2) lines.push(`- By activity: ${act.map((g) => `${g.group.split(" (")[0].toLowerCase()} sellers ${pct(g.retention)} (${g.wallets} wallets)`).join(", ")}.`);
  if (p) lines.push(`- Biggest single flow: ${sym(p.src)} → ${sym(p.dst)}, ${est(p.usd)} across ${p.wallets} wallet${p.wallets === 1 ? "" : "s"} (evidence: [sell](https://solscan.io/tx/${p.example.sellTx}), [buy](https://solscan.io/tx/${p.example.buyTx})).`);
  if (winLose) lines.push(`- Among sellers who had bought the token within the window, those at a profit put ${pct(win.retention)}${ciOf(win.retentionCI)} back into long-tail tokens and those at a loss ${pct(loss.retention)}${ciOf(loss.retentionCI)}${diffNote}${apart ? ". Same-day round trippers in profit and in loss differ in other ways too, so this describes them; it does not show that a loss changes behaviour" : ": not clearly different"}.`);
  if (r.medianSeller != null) lines.push(`- The typical seller: the median seller put ${pct(r.medianSeller)} of their own exits back into long-tail tokens ${within.toLowerCase()}.${r.medianSeller > r.retention + 0.05 ? " Retention above is per dollar, so sellers who cash out larger sums pull it down." : r.medianSeller < r.retention - 0.05 ? " Retention above is per dollar, so busy traders moving larger sums pull it up." : ""}`);
  if (stock) lines.push(`- Memecoins → tokenized stocks: ${pct(s.stocks.share, 2)} of exit money bought them, led by ${sym(stock.token)} (${est(stock.usd)}).`);
  lines.push("");
  const pastLine = (s.tape.bands ?? []).filter((b) => b.from >= 150).reduce((a, b) => a + b.wallets, 0);
  const botCount = pastLine && pastLine < s.tape.bots
    ? `${s.tape.bots.toLocaleString("en")} automated wallets (bots, market makers: ${pastLine.toLocaleString("en")} past the tape line of 150 trades, the rest estimated from sampled sellers whose full history showed a bot's pace)`
    : `${s.tape.bots.toLocaleString("en")} automated wallets (bots, market makers)`;
  lines.push(`**Coverage.** ${botCount}, ${pct(botShare)} of exit dollars on the pool tape, are set aside. ` +
    `${(s.sampling.followed + (s.sampling.bots ?? 0)).toLocaleString("en")} of ${s.sampling.sampled.toLocaleString("en")} sampled sellers have been followed ${s.final ? "through their full trade history" : "through their trades so far (the window is still open)"} (${(s.sampling.bots ?? 0).toLocaleString("en")} of them turned out to be automated too); the ${c.wallets.toLocaleString("en")} people with a long-tail exit that day are weighted to stand for ${Math.round(c.walletsWeighted).toLocaleString("en")} of the ${Math.max(0, s.tape.sellers - s.tape.bots).toLocaleString("en")} non-bot long-tail sellers estimated on the tape.` +
    (showDollars(s) ? "" : ` The dollar total is stated once ${pct(DOLLAR_HEADLINE_MIN_FOLLOW)} of sampled sellers are followed.`) +
    (s.verification?.checked ? ` ${s.verification.ok} of ${s.verification.checked} sampled sell and buy trades re-checked on Solana.` : ""));
  lines.push("");
  lines.push(`Method: FIFO proceeds tagging over each wallet's trades, 24-hour window. Data: CoinGecko API onchain trades.`);

  const thread: string[] = [];
  thread.push(`Where did Solana's exit money go on ${dayLabel(s.day)}?\n\n${showDollars(s) ? `Non-bot sellers on ${onPools} took ${usd(c.exitUsdWeighted)} out of long-tail tokens. ${within}, ${pct(r.retention)} was back in long-tail tokens.` : `${within}, ${pct(r.retention)} of what non-bot sellers on ${onPools} took out of long-tail tokens was back in long-tail tokens.`}${s.final ? "" : " (provisional)"}\n\nWe followed the wallets. 🧵`);
  if (cuts.length > 1) thread.push(`Bots and market makers, ${pct(botShare)} of exit dollars on the pool tape, are set aside. Depending on how many trades a day mark a wallet as one, the figure is ${pct(Math.min(...cuts))}–${pct(Math.max(...cuts))}.`);
  thread.push(`How fast: half of all reloads into another long-tail token came within ${mins(s.reload.medianMinutes)} of the sale${censored}.\n\n${within}: bought majors ${pct(r.byClass.major)}, bought tokenized stocks ${pct(r.byClass.stock, 1)}${(r.inTransit ?? 0) > 0.005 ? `, ${parkedWord} ${pct(r.inTransit)}` : ""}, not redeployed onchain ${pct(r.notRedeployed)}.`);
  if (m) thread.push(`Strongest magnet: $${sym(m.token)}, pulling ${est(m.usd)} of other tokens' exit money from ${m.wallets} wallets that had sold ${m.sources} different tokens.`);
  if (winLose) thread.push(apart
    ? `Winners vs losers (sellers who bought within the window): at a profit, ${pct(win.retention)} went back into the trenches; at a loss, ${pct(loss.retention)}${diffNote}. A description of two groups of same-day traders, not proof that a loss changes behaviour.`
    : `Winners vs losers (sellers who bought within the window): ${pct(win.retention)} at a profit, ${pct(loss.retention)} at a loss. Not clearly different: taking a loss didn't drive people out.`);
  if (r.medianSeller != null && r.medianSeller > r.retention + 0.05) thread.push(`The typical seller is stickier than the typical dollar: the median seller put ${pct(r.medianSeller)} of their exits back into long-tail tokens ${within.toLowerCase()}, against ${pct(r.retention)} of all exit dollars.`);
  thread.push(`Built on @coingecko_api onchain trades: each flow links two Solana trades by the same wallet${s.verification?.checked ? `; ${s.verification.ok}/${s.verification.checked} pairs, sampled by dollars, were confirmed onchain` : ""}. Method and open data in the repo. @superteam`);
  return { markdown: lines.join("\n") + "\n", thread: thread.map(fitTweet) };
}
