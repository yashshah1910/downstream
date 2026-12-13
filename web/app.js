// Downstream dashboard. Reads the JSON snapshots written by `npm run build` (web/data).
const $ = (s) => document.querySelector(s);
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const CLASS_COLOR = { longtail: "--river", same: "--shallows", major: "--majors", stock: "--stocks", lst: "--lst", transit: "--transit", none: "--bank" };
const CLASS_LABEL = {
  longtail: "Other long-tail tokens", same: "Same token again", major: "Majors (JUP, BONK, WBTC…)",
  stock: "Tokenized stocks & gold", lst: "Liquid staking (JitoSOL…)", transit: "Parked in a pool's quote asset", none: "Not redeployed onchain",
};
/** Under a 24-hour horizon, proceeds still in a pool's quote asset have not moved on yet: not "parked". */
const shortH = () => (DAY?.rates?.horizonHours ?? 24) < 24;
/** Labels for the river's right side on a phone, where the full ones do not fit. */
const SHORT_CLASS = { major: "Majors", stock: "Stocks", lst: "Staking", none: "Not redeployed" };
Object.defineProperty(SHORT_CLASS, "transit", { enumerable: true, get: () => (shortH() ? "Not moved on" : "Parked") });
const classLabel = (c) => (c === "transit" && shortH() ? "Not yet moved on from a pool's quote asset" : CLASS_LABEL[c]);

const fmtUsdExact = (v) => {
  if (v == null || !isFinite(v)) return "–";
  const a = Math.abs(v);
  if (a >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(v / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`;
  if (a >= 1e3) return `$${(v / 1e3).toFixed(a >= 1e4 ? 0 : 1)}k`;
  return `$${v.toFixed(0)}`;
};
/** Weighted dollar figures: marked "~" while under 90% of sampled sellers are examined. */
const fmtUsd = (v) => (DAY && v != null && isFinite(v) && (DAY.sampling?.followRate ?? 0) < 0.9 ? "~" : "") + fmtUsdExact(v);
const pct = (v, d = 0) => (v == null || !isFinite(v) ? "–" : `${(v * 100).toFixed(d)}%`);
const mins = (m) => (m == null ? "–" : m < 1 ? "under a minute" : m < 90 ? `${Math.round(m)} min` : `${(m / 60).toFixed(1)} h`);
const dayLabel = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

let IDX = null, DAY = null, DUP_SYMBOLS = new Set();
/** Symbol for a mint; when two mints of the day share a symbol, a mint suffix tells them apart. */
const sym = (a) => {
  const s = DAY?.tokens?.[a]?.symbol;
  if (!s) return `${a.slice(0, 4)}…${a.slice(-4)}`;
  return DUP_SYMBOLS.has(s.toLowerCase()) ? `${s} (${a.slice(0, 4)}…)` : s;
};
/** Where the day's tape came from, from the snapshot itself. */
const holesNote = () => {
  const h = DAY.source?.holes ?? [];
  if (!h.length) return "";
  const pools = new Set(h.map((x) => x.pool)).size;
  return ` On ${pools} busy pool${pools === 1 ? "" : "s"} the tape starts late or pauses for 45+ minutes (listed in the JSON as source.holes); sellers in those stretches are missing.`;
};
/** How complete the tape is: pool-hours read end to end, and followed sellers' trades found on it. */
const completenessNote = () => {
  const c = DAY.source?.completeness;
  if (!c?.hours) return "";
  return ` Tape check: ${c.hoursRead.toLocaleString("en-US")} of ${c.hours.toLocaleString("en-US")} pool-hours read end to end${c.followedTrades ? `; of followed sellers' $25+ buys in these pools, found through their own wallet histories (buys, because a wallet enters the sample through a sale on the tape), ${pct(c.onTape / c.followedTrades, 1)} (${pct(c.usdOnTape, 1)} of the dollars) are on the tape` : ""}.`;
};
const sourceNote = () => {
  const src = DAY.source, d0 = DAY.dayStart;
  if (!src) return "";
  if (!DAY.backfill) return holesNote() + completenessNote();
  const at = new Date(src.liveFrom * 1000).toISOString();
  const when = `${dayLabel(at.slice(0, 10))} at ${at.slice(11, 16)} UTC`;
  const hp = (src.hourlyPools ?? []).filter((n) => n > 0);
  const perHour = hp.length ? ` (${Math.min(...hp)}–${Math.max(...hp)} of them trading in any one hour)` : "";
  const capped = src.capped?.length ? ` ${src.capped.length} pool-hours were too busy to fetch in full and are incomplete.` : "";
  return (src.liveFrom >= d0 + 86400
    ? ` This day was backfilled after the fact from the ${src.pools} pools${perHour} that traded it among those still monitored when it was backfilled (live collection began ${when}); pools that had died by then are missing.`
    : ` Live collection began ${when}; the hours before that were backfilled from the pools still monitored at backfill time, so short-lived pools are under-counted. In all, ${src.pools} pools with a long-tail side appear on the day's tape${perHour}.`) + capped + holesNote() + completenessNote();
};
// Retention re-weighted to the previous final day's seller mix (same as mixStandardised in src/report.ts).
const mixRow = () => {
  const prev = IDX.days.filter((d) => d.day < DAY.day && d.final && d.wallets >= 20).at(-1);
  const g = DAY.byActivity ?? [];
  if (!prev?.mix || (DAY.rates.horizonHours ?? 24) !== 24 || g.length !== Object.keys(prev.mix).length || !g.every((x) => x.group in prev.mix)) return "";
  const std = g.reduce((a, x) => a + prev.mix[x.group] * x.retention, 0);
  return `<tr><td>Retention re-weighted to ${dayLabel(prev.day)}'s mix of casual and busy sellers (separates a change in who sold from a change in behaviour; ${dayLabel(prev.day)} read ${pct(prev.retention)})</td><td>${pct(std)}</td></tr>`;
};
/** A final day against the previous final day, in the daily note's words (src/report.ts, comparison): the raw change
 * with a sampling interval on the difference, on the previous day's pools, and re-weighted to its seller mix. */
const dayChange = () => {
  const prev = IDX.days.filter((d) => d.day < DAY.day && d.final && d.wallets >= 20).at(-1);
  const r = DAY.rates;
  if (!DAY.final || !prev || (r.horizonHours ?? 24) !== 24) return null;
  const label = dayLabel(prev.day).replace(/ \d{4}$/, "");
  const move = (a, b) => Math.abs(a - b) < 0.005 ? "unchanged" : `${a > b ? "up" : "down"} ${Math.abs((a - b) * 100).toFixed(1)} points`;
  const half = (ci) => ci ? (ci[1] - ci[0]) / 2 : null;
  const hw = half(r.retentionCI) != null && half(prev.retentionCI) != null ? Math.hypot(half(r.retentionCI), half(prev.retentionCI)) : null;
  const short = `${move(r.retention, prev.retention)[0].toUpperCase()}${move(r.retention, prev.retention).slice(1)} from ${label}${hw != null ? ` (±${(hw * 100).toFixed(1)} from sampling)` : ""}.`;
  const sp = DAY.sensitivity?.samePools;
  const frame = sp && sp.day === prev.day ? ` On ${label}'s ${sp.pools} pools it reads ${pct(sp.retention)}, ${move(sp.retention, prev.retention)}.` : "";
  const g = DAY.byActivity ?? [];
  const std = prev.mix && g.length === Object.keys(prev.mix).length && g.every((x) => x.group in prev.mix) ? g.reduce((a, x) => a + prev.mix[x.group] * x.retention, 0) : null;
  const mix = std != null ? ` With ${label}'s mix of casual and busy sellers, ${pct(std)}, ${move(std, prev.retention)}.` : "";
  // The same change at every bot pace both days share (src/report.ts paceChanges): a direction only if all agree.
  const cuts = (DAY.sensitivity?.botCutoffs ?? []).filter((c) => prev.botCuts?.[c.perDay] != null).sort((a, b) => a.perDay - b.perDay);
  let pace = "", robust = true;
  if (cuts.length >= 2) {
    const d = cuts.map((c) => (c.retention - prev.botCuts[c.perDay]) * 100);
    robust = d.every((x) => x <= -0.5) || d.every((x) => x >= 0.5);
    const signed = (x) => `${x >= 0.05 ? "+" : x <= -0.05 ? "−" : "±"}${Math.abs(x).toFixed(1)}`;
    pace = ` Marking wallets as bots at ${cuts.slice(0, -1).map((c) => c.perDay).join(", ")} or ${cuts.at(-1).perDay} trades a day, the change is ${d.map(signed).join(", ")} points: ${robust ? `${d[0] < 0 ? "down" : "up"} under every bot line` : "its direction depends on where the bot line is drawn"}.`;
  }
  return { short: robust ? short : `${short.slice(0, -1)}; the direction depends on the bot line.`, long: `${short}${frame}${mix}${pace}` };
};
const provisionalCaveat = () => {
  const h = DAY.rates.horizonHours ?? 24;
  if (h === 24) return " In replays of final days, readings at 24 hours over part of a day's exits have landed from about 3 points below to 5 points above the final figure.";
  const prev = IDX.days.filter((d) => d.day < DAY.day && d.final && d.wallets >= 20).at(-1);
  const at = prev?.retByLag?.[`${h}h`];
  if (at == null) return ` The 24-hour figure is usually higher than a ${h}-hour one.`;
  const r = DAY.rates.retention, label = dayLabel(prev.day).replace(/ \d{4}$/, "");
  const move = Math.abs(r - at) < 0.005 ? "unchanged" : `${r > at ? "up" : "down"} ${Math.abs((r - at) * 100).toFixed(1)} points`;
  return ` At the same ${h}-hour window that is ${move} from ${label}, which read ${pct(at)} at ${h} hours and ${pct(prev.retention)} at 24, so the 24-hour figure is usually higher.`;
};
/** Who the headline is about: sellers found on the monitored pools (their exits count in any pool). */
const onPools = () => (DAY.source?.pools ? `Solana's ${DAY.source.pools} busiest long-tail pools` : "Solana's busiest long-tail pools");
const showDollars = () => (DAY.sampling?.followRate ?? 0) >= 0.9;
/** The headline horizon in words: "within 24 hours" on a final day, shorter on a provisional one. */
const horizon = () => {
  const h = DAY.rates.horizonHours ?? 24;
  return h === 24 ? "within 24 hours" : h === 1 ? "within an hour" : `within ${h} hours`;
};
const tokLink = (a) => `<a class="tok" href="https://solscan.io/token/${esc(a)}" target="_blank" rel="noopener" title="${esc(DAY?.tokens?.[a]?.name || a)}">${esc(sym(a))}</a>`;
const txLink = (sig, label) => `<a href="https://solscan.io/tx/${esc(sig)}" target="_blank" rel="noopener">${label}</a>`;

async function getJson(url) {
  const r = await fetch(url, { cache: "no-cache" });
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
}

const theme = new URLSearchParams(location.search).get("theme");
if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;

async function init() {
  try {
    IDX = await getJson("data/index.json");
  } catch {
    $("#lede").textContent = "No snapshot yet. Run npm run build after the collector has followed some sellers.";
    return;
  }
  const params = new URLSearchParams(location.search);
  const sel = $("#day");
  for (const d of [...IDX.days].reverse()) {
    const o = document.createElement("option");
    o.value = d.day;
    o.textContent = `${dayLabel(d.day)}${d.inProgress ? " (day in progress)" : d.final ? "" : " (provisional)"}`;
    sel.append(o);
  }
  sel.value = params.get("day") && IDX.days.some((d) => d.day === params.get("day")) ? params.get("day") : IDX.latest;
  sel.addEventListener("change", () => { history.replaceState(null, "", `?day=${sel.value}${location.hash}`); load(sel.value); });
  await load(sel.value);
  // Sections only reach their final height once data has rendered, so honour deep links now.
  let target = null;
  try { target = location.hash && !location.hash.startsWith("#t=") ? document.querySelector(location.hash) : null; } catch { /* not a valid selector */ }
  if (target) target.scrollIntoView();
}

async function load(day) {
  DAY = await getJson(`data/days/${day}.json`);
  const seen = new Map();
  for (const t of Object.values(DAY.tokens ?? {})) if (t.symbol) { const k = t.symbol.toLowerCase(); seen.set(k, (seen.get(k) ?? 0) + 1); }
  DUP_SYMBOLS = new Set([...seen].filter(([, n]) => n > 1).map(([k]) => k));
  $("#json-link").href = `data/days/${day}.json`;
  $("#note-link").href = `data/notes/${day}.md`;
  renderLede();
  renderRiver();
  renderFindings();
  renderLag();
  renderHistory();
  renderTables();
  renderMatrix();
  renderWinLose();
  renderActivity();
  renderStocks();
  renderTokenPicker();
  renderMethod();
  $("#generated").textContent = `Snapshot built ${new Date(DAY.generatedAt).toUTCString()}.`;
}

function renderLede() {
  const r = DAY.rates, c = DAY.coverage;
  const seenAt = DAY.observedThrough ? new Date(DAY.observedThrough * 1000).toISOString() : null;
  const seenTo = seenAt ? `${dayLabel(seenAt.slice(0, 10)).replace(/ \d{4}$/, "")} ${seenAt.slice(11, 16)}` : null;
  const within = horizon();
  $("#lede").textContent = showDollars()
    ? `On ${dayLabel(DAY.day)}, non-bot sellers on ${onPools()} took ${fmtUsd(c.exitUsdWeighted)} out of long-tail tokens. ${within[0].toUpperCase() + within.slice(1)}, ${pct(r.retention)} of it was back in long-tail tokens; ${pct(r.byClass.longtail)} in a different one.`
    : `On ${dayLabel(DAY.day)}, ${pct(r.retention)} of the money non-bot sellers on ${onPools()} took out of long-tail tokens was back in long-tail tokens ${within}; ${pct(r.byClass.longtail)} in a different one.`;
  const cuts = (DAY.sensitivity?.botCutoffs ?? []).map((b) => b.retention);
  // The bot definition moves retention more than sampling does, so its range leads.
  const pace = cuts.length > 1 ? `${pct(Math.min(...cuts))}–${pct(Math.max(...cuts))} depending on how many trades a day mark a wallet as a bot` : "";
  const ci = r.retentionCI ? ` (${pace ? `${pace}; ` : ""}95% interval ${pct(r.retentionCI[0])}–${pct(r.retentionCI[1])} from sampling alone)` : "";
  const t = DAY.tape, smp = DAY.sampling;
  const examined = (smp?.followed ?? c.wallets) + (smp?.bots ?? 0);
  $("#lede-sub").textContent =
    `The other ${pct(r.byClass.same)} went back into the token just sold. ${pct(r.notRedeployed)} was not redeployed onchain ${within}. Median reload: ${mins(DAY.reload.medianMinutes)}${(r.horizonHours ?? 24) < 24 ? ` (among reloads ${within})` : ""}.${dayChange() ? ` ${dayChange().short}` : ""}`;
  // The caveats sit behind one line; a provisional day says so without opening it.
  const band = cuts.length > 1 ? `${pct(Math.min(...cuts))}–${pct(Math.max(...cuts))} across bot definitions` : "";
  const samp = r.retentionCI ? `${pct(r.retentionCI[0])}–${pct(r.retentionCI[1])} from sampling` : "";
  $("#sure-sum").textContent = `${DAY.final ? "" : "Provisional. "}How sure: ${[band, samp].filter(Boolean).join("; ") || "see the method"}`;
  $("#sure-body").textContent =
    `Retention${ci}. ${pct(r.redeployed)} bought some token, including ${pct(r.byClass.major)} majors and ${pct(r.byClass.stock, 1)} tokenized stocks${r.inTransit > 0.005 ? ((r.horizonHours ?? 24) < 24 ? `; ${pct(r.inTransit)} was still in the pool's quote asset (a non-money quote such as WBTC or a tokenized stock), not yet moved on` : `; ${pct(r.inTransit)} stayed parked in the pool's quote asset (a non-money quote such as WBTC or a tokenized stock) with no onward trade CoinGecko indexed`) : ""}.${dayChange() ? ` ${dayChange().long}` : ""}`;
  $("#lede-meta").textContent =
    `Bots and market makers, ${pct(t.exitUsd ? t.botExitUsd / t.exitUsd : 0)} of exit dollars on the tape, are set aside. ` +
    `${examined.toLocaleString()}${smp?.sampled ? ` of ${smp.sampled.toLocaleString()}` : ""} sampled sellers examined (${(smp?.followed ?? c.wallets).toLocaleString()} people followed, ${c.wallets.toLocaleString()} of them with a long-tail exit that day; ${(smp?.bots ?? 0).toLocaleString()} found to be bots).` +
    sourceNote() +
    (showDollars() ? "" : " Dollar figures are estimates (marked ~) until 90% are examined.") +
    (DAY.final ? "" : ` Provisional: measured over exits followed for at least ${(r.horizonHours ?? 24) === 1 ? "an hour" : `${r.horizonHours ?? 24} hours`} (${pct(r.horizonCoverage ?? 0)} of exit dollars), trades seen to ${seenTo ?? "now"} UTC.${provisionalCaveat()}`);
  const v = DAY.verification;
  $("#verified").innerHTML = v && v.checked
    ? `<a href="#method">${v.ok} of ${v.checked} sampled trade pairs confirmed onchain</a>`
    : "";
}

const FIXED_COLS = { "Majors": "major", "Tokenized stocks": "stock", "LSTs": "lst", "In transit": "transit", "Not redeployed": "none" };

/** The launchpad matrix, with launchpads under 4% of exits merged so every node in the river is legible. */
function riverData() {
  // The matrix is read at the headline horizon, so its own row totals are the base.
  const lp = DAY.launchpads, total = lp.exitUsd.reduce((a, v) => a + v, 0) || 1;
  const rowKeep = lp.rows.map((r, i) => lp.exitUsd[i] / total >= 0.04);
  const colTot = lp.cols.map((_, j) => lp.usd.reduce((a, row) => a + row[j], 0));
  // Fixed destinations under 1% would only stack unreadable labels; the matrix below still shows them.
  const colKeep = lp.cols.map((c, j) => c in FIXED_COLS ? colTot[j] / total >= 0.01 : colTot[j] / total >= 0.04);
  const rows = [], rowOf = [];
  lp.rows.forEach((r, i) => { const name = rowKeep[i] ? r : "Other launchpads"; if (!rows.includes(name)) rows.push(name); rowOf[i] = rows.indexOf(name); });
  const cols = [], colOf = [];
  lp.cols.forEach((c, j) => {
    if (c in FIXED_COLS && !colKeep[j]) { colOf[j] = -1; return; }
    const name = colKeep[j] ? c : "Other launchpads";
    if (!cols.some((x) => x.col === name)) cols.push({ col: name, cls: FIXED_COLS[name] ?? "longtail", label: FIXED_COLS[name] ? classLabel(FIXED_COLS[name]) : name === "Other launchpads" ? "Tokens on other launchpads" : `${name} tokens` });
    colOf[j] = cols.findIndex((x) => x.col === name);
  });
  const cols2 = [...cols.filter((c) => c.cls === "longtail"), ...cols.filter((c) => c.cls !== "longtail")];
  const remap = cols.map((c) => cols2.indexOf(c));
  const usd = rows.map(() => cols2.map(() => 0));
  lp.usd.forEach((row, i) => row.forEach((v, j) => { if (colOf[j] >= 0) usd[rowOf[i]][remap[colOf[j]]] += v; }));
  return { rows, cols: cols2, usd };
}

function renderRiver() {
  const el = $("#river");
  el.innerHTML = "";
  if (!DAY.launchpads.rows.length || !window.d3?.sankey) { el.textContent = "No flows yet for this day."; return; }
  const { rows, cols, usd } = riverData();
  const narrow = el.clientWidth < 640;
  const W = Math.max(narrow ? 360 : 640, el.clientWidth), H = Math.max(360, Math.min(560, 64 * Math.max(rows.length, cols.length)));
  const nodes = [
    ...rows.map((r, i) => ({ id: `s${i}`, name: r === "Other DEX" ? "Other DEX tokens" : r === "Other launchpads" ? "Other launchpads" : `${r} tokens`, short: r === "Other launchpads" ? "Other pads" : r, side: "src" })),
    ...cols.map((d, j) => ({ id: `d${j}`, name: d.label, short: d.cls === "longtail" ? d.label.replace(/ tokens$/, "").replace(/^Tokens on other launchpads$/, "Other pads") : SHORT_CLASS[d.cls] ?? d.label, cls: d.cls, side: "dst" })),
  ];
  const links = [];
  usd.forEach((row, i) => row.forEach((v, j) => { if (v > 0) links.push({ source: `s${i}`, target: `d${j}`, value: v, cls: cols[j].cls }); }));
  const sk = d3.sankey().nodeId((d) => d.id).nodeWidth(10).nodePadding(22).nodeSort(null)
    .extent([[narrow ? 78 : 160, 10], [W - (narrow ? 96 : 240), H - 10]]);
  const g = sk({ nodes: nodes.map((d) => ({ ...d })), links: links.map((d) => ({ ...d })) });
  const svg = d3.select(el).append("svg").attr("viewBox", `0 0 ${W} ${H}`).classed("narrow", narrow);
  const tip = tooltip();
  svg.append("g").selectAll("path").data(g.links).join("path").attr("class", "link")
    .attr("d", d3.sankeyLinkHorizontal()).attr("fill", "none")
    .attr("stroke", (d) => css(CLASS_COLOR[d.cls])).attr("stroke-width", (d) => Math.max(1, d.width)).attr("opacity", 0.55)
    .on("mousemove", (ev, d) => tip.show(ev, `${esc(d.source.name)} → ${esc(d.target.name)}<br><b>${fmtUsd(d.value)}</b>, ${pct(d.value / d.source.value)} of these exits`))
    .on("mouseleave", tip.hide);
  const node = svg.append("g").selectAll("g").data(g.nodes).join("g");
  node.append("rect").attr("x", (d) => d.x0).attr("y", (d) => d.y0).attr("width", (d) => d.x1 - d.x0).attr("height", (d) => Math.max(1, d.y1 - d.y0))
    .attr("fill", (d) => (d.side === "src" ? css("--ink") : css(CLASS_COLOR[d.cls]))).attr("rx", 2);
  const lx = (d) => (d.side === "src" ? d.x0 - (narrow ? 6 : 10) : d.x1 + (narrow ? 6 : 10));
  const label = node.append("text").attr("x", lx).attr("y", (d) => (d.y0 + d.y1) / 2).attr("text-anchor", (d) => (d.side === "src" ? "end" : "start"));
  label.append("tspan").attr("class", "node-label").attr("dy", "-0.15em").text((d) => (narrow ? d.short : d.name));
  label.append("title").text((d) => d.name);
  label.append("tspan").attr("class", "node-value").attr("x", lx).attr("dy", "1.25em")
    .text((d) => (showDollars() && !narrow ? `${fmtUsd(d.value)} · ` : "") + pct(d.value / (DAY.launchpads.exitUsd.reduce((a, v) => a + v, 0) || 1)));
  $("#river-cap").textContent = `Left: the launchpad each sold token was launched on. Right: what its sellers bought with the proceeds ${horizon()}${DAY.final ? "" : `, over the exits followed that long, like the headline`}. Width is dollars, weighted to stand for all non-bot sellers on the tape. Launchpads under 4% are grouped; majors, stocks or staking under 1% are left out here and shown in the matrix below.`;
}

function tooltip() {
  let t = document.querySelector(".tip");
  if (!t) { t = document.createElement("div"); t.className = "tip"; t.hidden = true; document.body.append(t); }
  return {
    show(ev, html) { t.innerHTML = html; t.hidden = false; t.style.left = `${Math.min(ev.clientX + 14, innerWidth - 300)}px`; t.style.top = `${ev.clientY + 14}px`; },
    hide() { t.hidden = true; },
  };
}

function findings() {
  const out = [];
  const r = DAY.rates, m = DAY.magnets[0];
  const act = (DAY.byActivity ?? []).filter((g) => g.wallets >= 10);
  if (act.length >= 2) {
    const lo = act[0], hi = act[act.length - 1];
    out.push(`Busy traders carry the headline. ${lo.group.split(" (")[0]} sellers (${lo.wallets} wallets) put ${pct(lo.retention)} of their exit dollars back in long-tail tokens ${horizon()}; ${hi.group.split(" (")[0].toLowerCase()} ones (${hi.wallets} wallets) ${pct(hi.retention)}, and they made ${pct(hi.exitUsd / act.reduce((a, g) => a + g.exitUsd, 0))} of the exit dollars.${r.medianSeller != null && r.medianSeller > r.retention + 0.05 ? ` Yet the typical seller stays: the median seller put ${pct(r.medianSeller)} of their own exits back. Retention is counted per dollar, so sellers who cash out larger sums pull it below what most sellers do.` : ""}`);
  }
  if (DAY.reload.medianMinutes != null) {
    const fast = r.byLag.find((l) => l.within === "1h");
    out.push(`Exit money moves fast: ${pct(fast.retention)} of it was back in long-tail tokens (rebuys of the same token included) within an hour of the sale, and half of all reloads into another long-tail token came within ${mins(DAY.reload.medianMinutes)} of the sale${(r.horizonHours ?? 24) < 24 ? ` (counting reloads ${horizon()} only, so far)` : ""}.`);
  }
  if (m) out.push(`${sym(m.token)} was the strongest magnet, pulling ${fmtUsd(m.usd)} of other tokens' exit money from ${m.wallets} followed wallets who had sold ${m.sources} different tokens.`);
  const [win, loss] = DAY.winnersLosers;
  if (win?.wallets >= 10 && loss?.wallets >= 10 && win.retentionCI && loss.retentionCI) {
    // The same wallet can sell at a profit and at a loss, so the difference gets its own paired interval.
    const d = DAY.winLoseDiffCI;
    const apart = d ? d[0] > 0 || d[1] < 0 : false;
    const hi = win.retention > loss.retention ? win : loss, lo = hi === win ? loss : win;
    out.push(apart
      ? `Among sellers who had bought the token the same day, those who took a ${hi === win ? "profit" : "loss"} went back in more: ${pct(hi.retention)} against ${pct(lo.retention)} (the difference's 95% interval, resampling wallets, is ${(Math.abs(hi === win ? d[0] : d[1]) * 100).toFixed(1)}–${(Math.abs(hi === win ? d[1] : d[0]) * 100).toFixed(1)} points). Same-day traders in profit and in loss differ in other ways too, so this describes them rather than showing that a loss changes behaviour.`
      : `Among sellers who had bought the token the same day, winners (${pct(win.retention)}) and losers (${pct(loss.retention)}) were not clearly different.`);
  }
  if (DAY.stocks.usd > 0 && DAY.stocks.top[0]) out.push(`${pct(DAY.stocks.share, 1)} of memecoin exit money crossed into tokenized stocks and gold, led by ${sym(DAY.stocks.top[0].token)} (${fmtUsd(DAY.stocks.top[0].usd)}).`);
  const lp = DAY.launchpads, pi = lp.rows.indexOf("pump.fun"), pc = lp.cols.indexOf("pump.fun");
  if (pi >= 0 && pc >= 0 && lp.rebuyUsd) {
    // Money into *other* long-tail tokens (rebuys of the token sold are left out), by launchpad of origin.
    const tail = (i) => lp.cols.reduce((a, c, j) => a + (c in FIXED_COLS ? 0 : lp.usd[i][j]), 0) - lp.rebuyUsd[i];
    const own = tail(pi), others = lp.rows.reduce((a, _, i) => a + (i === pi ? 0 : tail(i)), 0);
    const ownShare = own > 0 ? (lp.usd[pi][pc] - lp.rebuyUsd[pi]) / own : null;
    const othersShare = others > 0 ? lp.rows.reduce((a, _, i) => a + (i === pi ? 0 : lp.usd[i][pc]), 0) / others : null;
    if (ownShare != null && othersShare != null) out.push(ownShare > othersShare * 1.2
      ? `pump.fun sellers stay on pump.fun: ${pct(ownShare)} of their money that went into other new tokens went to pump.fun tokens, against ${pct(othersShare)} for sellers from other launchpads.`
      : `pump.fun sellers were no more loyal than anyone else: ${pct(ownShare)} of their money into other new tokens went to pump.fun tokens, against ${pct(othersShare)} for sellers from other launchpads.`);
  }
  return out.slice(0, 4);
}
function renderFindings() { $("#findings").innerHTML = findings().map((f) => `<li>${esc(f)}</li>`).join(""); }

function renderLag() {
  const el = $("#lag"); el.innerHTML = "";
  const data = DAY.rates.byLag;
  const W = Math.max(320, el.clientWidth), H = 200, m = { t: 12, r: 12, b: 28, l: 40 };
  const svg = d3.select(el).append("svg").attr("class", "chart").attr("viewBox", `0 0 ${W} ${H}`);
  const x = d3.scaleBand().domain(data.map((d) => d.within)).range([m.l, W - m.r]).padding(0.35);
  const y = d3.scaleLinear().domain([0, Math.max(0.2, d3.max(data, (d) => d.redeployed)) * 1.1]).range([H - m.b, m.t]);
  svg.append("g").attr("class", "grid").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(4).tickSize(-(W - m.l - m.r)).tickFormat("")).select(".domain").remove();
  svg.append("g").attr("class", "axis").attr("transform", `translate(0,${H - m.b})`).call(d3.axisBottom(x).tickFormat((d) => `within ${d}`));
  svg.append("g").attr("class", "axis").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(4).tickFormat(d3.format(".0%"))).select(".domain").remove();
  const bw = x.bandwidth() / 2;
  const seen = data.filter((d) => (d.coverage ?? 1) > 0);
  svg.selectAll("text.pending").data(data.filter((d) => (d.coverage ?? 1) === 0)).join("text").attr("class", "note")
    .attr("x", (d) => x(d.within) + x.bandwidth() / 2).attr("y", y(0) - 8).attr("text-anchor", "middle").attr("fill", css("--muted")).text("pending");
  // A bucket measured over under half of exit dollars leans on the earliest exits: drawn hollow, not solid.
  const thin = (d) => (d.coverage ?? 1) < 0.5;
  const paint = (sel, color) => sel.attr("fill", (d) => (thin(d) ? "none" : color)).attr("stroke", color)
    .attr("stroke-width", (d) => (thin(d) ? 1.5 : 0)).attr("stroke-dasharray", (d) => (thin(d) ? "3 2" : null));
  paint(svg.selectAll("rect.any").data(seen).join("rect").attr("x", (d) => x(d.within)).attr("width", bw - 2).attr("y", (d) => y(d.redeployed)).attr("height", (d) => y(0) - y(d.redeployed)), css("--bank"));
  paint(svg.selectAll("rect.ret").data(seen).join("rect").attr("x", (d) => x(d.within) + bw).attr("width", bw - 2).attr("y", (d) => y(d.retention)).attr("height", (d) => y(0) - y(d.retention)), css("--river"));
  $("#reload-note").innerHTML = `<span class="chip" style="background:var(--bank)"></span>Into any token <span class="chip" style="background:var(--river);margin-left:12px"></span>Back into long-tail tokens. Each bar is measured over the exits followed for at least that long${DAY.final ? "" : ` (${DAY.rates.byLag.map((l) => `${l.within}: ${l.coverage ? `${pct(l.coverage)} of exit dollars` : "none yet"}`).join(", ")}; dashed bars cover under half of them, the earliest exits, so they are not comparable with the headline)`}. Median reload: ${mins(DAY.reload.medianMinutes)} per exit, ${mins(DAY.reload.medianMinutesUsd)} per dollar.`;
}

function renderHistory() {
  const el = $("#history"); el.innerHTML = "";
  // A day still in progress has a growing tape: it joins the series once it has ended.
  const data = IDX.days.filter((d) => d.wallets >= 20 && !d.inProgress);
  $("#history-cap").hidden = data.length < 2;
  if (data.length < 2) { el.innerHTML = `<p class="note">The series starts on ${dayLabel(IDX.days[0]?.day ?? DAY.day)}; a second day appears once its follow-up has run.</p>`; return; }
  const W = Math.max(320, el.clientWidth), H = 220, m = { t: 12, r: 16, b: 28, l: 44 };
  const svg = d3.select(el).append("svg").attr("class", "chart").attr("viewBox", `0 0 ${W} ${H}`);
  const x = d3.scalePoint().domain(data.map((d) => d.day)).range([m.l, W - m.r]).padding(0.3);
  const y = d3.scaleLinear().domain([0, 1]).range([H - m.b, m.t]);
  svg.append("g").attr("class", "grid").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(4).tickSize(-(W - m.l - m.r)).tickFormat("")).select(".domain").remove();
  svg.append("g").attr("class", "axis").attr("transform", `translate(0,${H - m.b})`).call(d3.axisBottom(x).tickFormat(dayLabel));
  svg.append("g").attr("class", "axis").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(4).tickFormat(d3.format(".0%"))).select(".domain").remove();
  // The 24-hour series only joins days read at 24 hours; a provisional day read earlier would fake a drop.
  const full = data.filter((d) => (d.horizonHours ?? 24) === 24);
  const ci = full.filter((d) => d.retentionCI);
  svg.append("path").datum(ci).attr("fill", css("--river")).attr("opacity", 0.15)
    .attr("d", d3.area().x((d) => x(d.day)).y0((d) => y(d.retentionCI[0])).y1((d) => y(d.retentionCI[1])));
  svg.append("path").datum(full).attr("fill", "none").attr("stroke", css("--river")).attr("stroke-width", 2.5).attr("d", d3.line().x((d) => x(d.day)).y((d) => y(d.retention)));
  const hour = data.filter((d) => d.ret1h != null);
  svg.append("path").datum(hour).attr("fill", "none").attr("stroke", css("--shallows")).attr("stroke-width", 1.5).attr("d", d3.line().x((d) => x(d.day)).y((d) => y(d.ret1h)));
  const tag = (d, v, text, color) => {
    const right = x(d.day) > W / 2;
    svg.append("text").attr("x", x(d.day) + (right ? -10 : 10)).attr("y", y(v) - 8).attr("text-anchor", right ? "end" : "start").attr("fill", color).attr("font-size", 12).text(text);
  };
  if (full.length) tag(full.at(-1), full.at(-1).retention, "within 24 hours", css("--river"));
  if (hour.length) tag(hour.at(-1), hour.at(-1).ret1h, "within an hour", css("--shallows"));
  // Hollow: fewer than 90% of the day's sampled sellers examined yet, so the point may still move.
  svg.selectAll("circle.hour").data(hour).join("circle").attr("class", "hour").attr("cx", (d) => x(d.day)).attr("cy", (d) => y(d.ret1h)).attr("r", 3.5)
    .attr("fill", (d) => ((d.followRate ?? 1) >= 0.9 ? css("--shallows") : css("--paper"))).attr("stroke", css("--shallows")).attr("stroke-width", 1.5);
  const fng = (IDX.fearGreed ?? []).filter(([d]) => x(d) !== undefined);
  if (fng.length > 1) {
    svg.append("path").datum(fng).attr("fill", "none").attr("stroke", css("--stocks")).attr("stroke-width", 1.5).attr("stroke-dasharray", "4 3")
      .attr("d", d3.line().x((d) => x(d[0])).y((d) => y(d[1] / 100)));
  }
  svg.selectAll("circle.day").data(full).join("circle").attr("class", "day").attr("cx", (d) => x(d.day)).attr("cy", (d) => y(d.retention)).attr("r", (d) => (d.day === DAY.day ? 6 : 4))
    .attr("fill", (d) => (d.final && !d.backfill ? css("--river") : css("--paper"))).attr("stroke", css("--river")).attr("stroke-width", 2)
    .style("cursor", "pointer").on("click", (_, d) => { $("#day").value = d.day; $("#day").dispatchEvent(new Event("change")); });
}

function renderTables() {
  const max = d3.max(DAY.magnets, (d) => d.usd) || 1;
  $("#magnets tbody").innerHTML = DAY.magnets.slice(0, 12).map((d) => `<tr><td>${tokLink(d.token)}<small>${esc(clsLabelShort(d.token))}</small><div class="bar" style="width:${(100 * d.usd) / max}%"></div></td><td class="num">${fmtUsd(d.usd)}</td><td class="num">${d.wallets}</td><td class="num">${d.sources}</td></tr>`).join("") || emptyRow(4);
  $("#feeders tbody").innerHTML = DAY.feeders.slice(0, 12).map((d) => `<tr class="clickable" data-token="${esc(d.token)}"><td>${tokLink(d.token)}${(d.sameSize?.share ?? 0) >= 0.25 ? ` <small class="note" title="${d.sameSize.wallets} wallets sold exactly the same amount of it: a launch bundle or an airdrop being sold, not independent traders">bundle ${pct(d.sameSize.share)}</small>` : ""}</td><td class="num">${fmtUsd(d.exitUsd)}</td><td class="num">${pct(Math.max(0, d.retention - (d.rebuy ?? 0)))}</td><td class="num">${pct(d.rebuy ?? 0)}${(d.rebuy ?? 0) >= 0.8 ? ` <small class="note" title="Most of what its sellers took out went straight back into it: churn rather than an exit">churn</small>` : ""}</td><td>${d.topDest && (d.retention - (d.rebuy ?? 0)) >= 0.01 ? esc(sym(d.topDest)) : "–"}</td></tr>`).join("") || emptyRow(5);
  for (const tr of document.querySelectorAll("#feeders tr.clickable")) tr.addEventListener("click", (e) => { if (e.target.closest("a")) return; showToken(tr.dataset.token, true); });
  $("#pairs tbody").innerHTML = DAY.pairs.slice(0, 20).map((p) => `<tr><td>${tokLink(p.src)}</td><td class="arrow">→</td><td>${tokLink(p.dst)}</td><td class="num">${fmtUsd(p.usd)}</td><td class="num">${p.wallets}</td><td class="num">${p.medianLagMin != null ? mins(p.medianLagMin) : "–"}</td><td>${p.example.sellTx === p.example.buyTx ? txLink(p.example.sellTx, "one swap") : `${txLink(p.example.sellTx, "sell")} · ${txLink(p.example.buyTx, "buy")}`}</td></tr>`).join("") || emptyRow(7);
}
const emptyRow = (n) => `<tr><td colspan="${n}" class="note">Nothing yet: a row needs at least three different wallets.</td></tr>`;
function clsLabelShort(a) {
  const c = DAY.tokens?.[a]?.cls;
  return c === "stock" ? "stock" : c === "major" ? "major" : c === "lst" ? "LST" : "";
}

function renderMatrix() {
  const lp = DAY.launchpads;
  if (!lp.rows.length) { $("#matrix").innerHTML = ""; return; }
  const color = d3.scaleSequential([0, 0.8], d3.interpolateRgb(css("--paper-2"), css("--river")));
  const head = `<tr><th></th>${lp.cols.map((c) => `<th class="col">${esc(c === "In transit" ? (shortH() ? "Not moved on yet" : "Parked") : c)}</th>`).join("")}<th class="col">Exits</th></tr>`;
  // A row needs three different wallets, like every other table; smaller launchpads still count in the river.
  const body = lp.rows.map((r, i) => {
    if (lp.wallets && lp.wallets[i] < 3) return "";
    const tot = lp.exitUsd[i] || 1;
    return `<tr><th>${esc(r)}</th>${lp.usd[i].map((v, j) => {
      const s = v / tot;
      return `<td style="background:${color(s)};color:${s > 0.45 ? css("--paper") : css("--ink")}" title="${esc(r)} → ${esc(lp.cols[j])}: ${fmtUsd(v)}">${s >= 0.005 ? pct(s) : ""}</td>`;
    }).join("")}<td class="note">${fmtUsd(tot)}</td></tr>`;
  }).join("");
  $("#matrix").innerHTML = `<table>${head}${body}</table>`;
}

function hbars(rows) {
  return rows.map((r) => `<div class="dest-row"><span>${r.label}</span><div class="track"><div class="fill" style="width:${Math.min(100, r.v * 100)}%;background:${r.color}"></div></div><span class="num">${r.text}</span></div>`).join("");
}
function renderActivity() {
  const g = DAY.byActivity ?? [];
  $("#activity").innerHTML = g.length ? hbars(g.map((b) => ({
    label: `${esc(b.group)} <small class="note">(${b.wallets} wallets, ${pct(b.exitUsd / (g.reduce((a, x) => a + x.exitUsd, 0) || 1))} of exit dollars)</small>`, v: b.retention, color: css("--river"),
    text: `${pct(b.retention)}${b.retentionCI ? ` <small class="note">${pct(b.retentionCI[0])}–${pct(b.retentionCI[1])}</small>` : ""}`,
  }))) + `<p class="note">Bar: share back in long-tail tokens ${horizon()}, with a 95% interval; of it, into other tokens rather than the same one: ${g.map((b) => `${esc(b.group.split(" (")[0].toLowerCase())} ${pct(b.other)}`).join(", ")}. Sales counted are the seller's $25+ transactions that day that sold a token. Buys are left out because buying again is what the bar measures; 150 or more transactions of any kind make a bot.</p>` : "";
}
function renderWinLose() {
  $("#winlose").innerHTML = hbars(DAY.winnersLosers.map((g) => ({
    label: `${esc(g.group)} <small class="note">(${g.wallets ?? "?"} wallets, ${g.lots} exits)</small>`, v: g.retention, color: css("--river"),
    text: `${pct(g.retention)}${g.retentionCI ? ` <small class="note">${pct(g.retentionCI[0])}–${pct(g.retentionCI[1])}</small>` : ""}`,
  })))
    + `<p class="note">Bar: share back in long-tail tokens ${horizon()}, with a 95% interval. Profit and loss are known only for positions bought within the window, so those two groups are same-day traders; "bought before the window" holds everyone else. Median reload: ${DAY.winnersLosers.map((g) => `${esc(g.group.toLowerCase())} ${mins(g.medianReloadMin)}`).join("; ")}.</p>`;
}
function renderStocks() {
  const s = DAY.stocks;
  const max = d3.max(s.top, (d) => d.usd) || 1;
  $("#stocks").innerHTML = `<p><b>${pct(s.share, 2)}</b> of long-tail exit money (${fmtUsd(s.usd)}) bought tokenized stocks and gold ${horizon()}. Proceeds that only stayed in a stock that quoted the sold token's pool are not counted: that is a hold, not a choice.</p>` +
    (s.top.length ? hbars(s.top.slice(0, 6).map((d) => ({ label: tokLink(d.token), v: d.usd / max, color: css("--stocks"), text: fmtUsd(d.usd) }))) : `<p class="note">No followed seller bought a tokenized stock on this day.</p>`);
}

function renderTokenPicker() {
  const sel = $("#token-pick");
  const entries = Object.entries(DAY.sources);
  sel.innerHTML = entries.map(([a, s]) => `<option value="${esc(a)}">${esc(sym(a))} · ${fmtUsd(s.exitUsd)} sold</option>`).join("");
  sel.onchange = () => showToken(sel.value, false);
  const fromHash = location.hash.startsWith("#t=") ? decodeURIComponent(location.hash.slice(3)) : null;
  showToken(fromHash && DAY.sources[fromHash] ? fromHash : entries[0]?.[0], false);
  if (fromHash) $("#token").scrollIntoView();
}
function showToken(addr, scroll) {
  if (!addr) { $("#token-detail").innerHTML = `<p class="note">No sellers followed yet for this day.</p>`; return; }
  const s = DAY.sources[addr];
  $("#token-pick").value = addr;
  if (!s) { $("#token-detail").innerHTML = `<p class="note">This token is not among the 60 most-sold tokens of the day.</p>`; return; }
  const rows = s.dests.map((d) => ({ label: `${tokLink(d.token)} <small class="note">${d.cls === "same" ? "rebuy" : d.cls === "longtail" ? "" : esc(d.cls)}</small>`, v: d.usd / s.exitUsd, color: css(CLASS_COLOR[d.cls]), text: fmtUsd(d.usd) }));
  if (s.otherUsd > 0) rows.push({ label: `Other tokens <small class="note">(${s.otherCount})</small>`, v: s.otherUsd / s.exitUsd, color: css("--river"), text: fmtUsd(s.otherUsd) });
  if (s.transitUsd > 0) rows.push({ label: classLabel("transit"), v: s.transitUsd / s.exitUsd, color: css("--transit"), text: fmtUsd(s.transitUsd) });
  rows.push({ label: "Not redeployed onchain", v: s.notRedeployedUsd / s.exitUsd, color: css("--bank"), text: fmtUsd(s.notRedeployedUsd) });
  $("#token-detail").innerHTML = `<p>Sellers of ${tokLink(addr)} took out <b>${fmtUsd(s.exitUsd)}</b> (${s.wallets} followed wallets). Median reload into another long-tail token: ${mins(s.medianReloadMin)}. <a href="#t=${esc(addr)}">Link to this view</a></p>` + hbars(rows);
  if (scroll) { history.replaceState(null, "", `#t=${addr}`); $("#token").scrollIntoView(); }
}

function renderMethod() {
  const c = DAY.coverage, t = DAY.tape;
  $("#coverage").innerHTML = `<h3>Coverage for ${dayLabel(DAY.day)}</h3><table class="kv">
    <tr><td>Sellers of long-tail tokens on the pool tape</td><td>${t.sellers.toLocaleString()}</td></tr>
    <tr><td>Their exits on the tape</td><td>${fmtUsd(t.exitUsd)}</td></tr>
    <tr><td>Automated wallets set aside (bots, market makers; tape rule plus those found in the follow-up, estimated)</td><td>${t.bots.toLocaleString()} · ${fmtUsd(t.botExitUsd)}</td></tr>
    <tr><td>Non-bot sellers' exits on the tape</td><td>${fmtUsd(Math.max(0, t.exitUsd - t.botExitUsd))}</td></tr>
    <tr><td>The same sellers' exits across every pool, weighted (what the index measures)</td><td>${fmtUsd(c.exitUsdWeighted)}. Larger than the tape figure: the follow-up sees every pool, not only the monitored ones, and counts each sale (gross).</td></tr>
    <tr><td>Sampled sellers examined through their ${DAY.final ? "full trade history" : "trades so far"}</td><td>${DAY.sampling?.sampled ? `${(DAY.sampling.followed + DAY.sampling.bots).toLocaleString()} of ${DAY.sampling.sampled.toLocaleString()} (${pct(DAY.sampling.followRate)}): ${DAY.sampling.followed.toLocaleString()} people, ${DAY.sampling.bots.toLocaleString()} bots; ${c.wallets.toLocaleString()} people with a long-tail exit that day` : c.wallets.toLocaleString()}</td></tr>
    <tr><td>Non-bot sellers on the tape they stand for (post-stratified by seller size)</td><td>${Math.round(c.walletsWeighted).toLocaleString()}</td></tr>
    <tr><td>Exits followed / long-tail tokens sold</td><td>${c.exits.toLocaleString()} / ${c.sourceTokens.toLocaleString()}</td></tr>
    <tr><td>Exit dollars with a complete 24-hour window</td><td>${pct(c.windowComplete)}</td></tr>
    <tr><td>Sampling rate by seller size</td><td>${DAY.sampling.strata.map((s) => `${esc(s.name)} ${pct(s.p)}${s.sampled != null ? ` (${s.followed + (s.bots ?? 0)}/${s.sampled} followed${s.bots ? `, ${s.bots} bots` : ""})` : ""}`).join(", ")}</td></tr></table>`;
  const v = DAY.verification;
  const ver = v && v.checked ? `<h3>Checked against Solana</h3>
    <p>${v.ok} of ${v.checked} sell and buy trade pairs, sampled in proportion to their dollars (so the share confirmed is a dollar-weighted rate), were confirmed with <code>getTransaction</code> on a ${esc(v.rpc)}: the trader signed both transactions, the sold token left and the bought token arrived, in the amounts CoinGecko reported (within 2%). This confirms the trades; that the sale's proceeds paid for the buy is the method's assumption.</p>
    ${fundingNote(v)}
    ${v.failures.length ? `<table class="kv">${v.failures.map((f) => `<tr><td>${txLink(f.sellTx, "sell")} · ${txLink(f.buyTx, "buy")}</td><td>${esc(f.detail)}</td></tr>`).join("")}</table>` : ""}` : "";
  const s = DAY.sensitivity;
  const pend = (w, v) => ((DAY.rates.byLag.find((l) => l.within === w)?.coverage ?? 1) > 0 ? pct(v) : "pending");
  $("#sensitivity").innerHTML = ver + `<h3>Does the answer depend on the method?</h3><table class="kv">
    <tr><td>Retention with a 1-hour window</td><td>${pend("1h", s.window1h)}</td></tr>
    <tr><td>Retention with a 6-hour window</td><td>${pend("6h", s.window6h)}</td></tr>
    <tr><td>Retention with a 24-hour window${(DAY.rates.horizonHours ?? 24) === 24 ? " (headline)" : ` (${pct(DAY.rates.byLag.find((l) => l.within === "24h")?.coverage ?? 0)} of exit dollars followed that long so far)`}</td><td>${pend("24h", s.window24h)}</td></tr>
    <tr><td>Retention matching sales to buys newest-first (LIFO) instead of oldest-first</td><td>${s.lifoRetention != null ? pct(s.lifoRetention) + (DAY.final ? "" : ` (same exits, same ${DAY.rates.horizonHours ?? 24}-hour horizon)`) : "–"}</td></tr>
    ${s.samePools ? `<tr><td>Retention counting only sellers on ${dayLabel(s.samePools.day)}'s ${s.samePools.pools} tape pools (holds the frame fixed for the day-on-day comparison)</td><td>${pct(s.samePools.retention)} (${s.samePools.wallets} wallets)</td></tr>` : ""}
    ${mixRow()}
    ${DAY.sameSize ? `<tr><td>Retention without identical-size sales (five or more wallets selling exactly the same amount of a token: a launch bundle or an airdrop being sold; ${pct(DAY.sameSize.share, 1)} of exit dollars, ${DAY.sameSize.wallets} wallets)</td><td>${pct(DAY.sameSize.retentionWithout)}</td></tr>` : ""}
    ${DAY.rates.retainedBySwap != null ? `<tr><td>Retention without token-for-token swaps (one transaction, no money in between: either a pool quoted in another long-tail token, where the pool may have chosen the destination as much as the seller did, or a route the seller picked)</td><td>${pct(DAY.rates.retention - DAY.rates.retainedBySwap)}</td></tr>` : ""}
    ${(s.botCutoffs ?? []).map((b) => `<tr><td>Retention counting followed wallets trading ${b.perDay}+ times a day as bots${b.headline ? " (headline)" : " (the tape line stays at 150)"}</td><td>${pct(b.retention)} (${b.wallets} wallets)</td></tr>`).join("")}
    <tr><td>95% bootstrap interval over wallets, resampled within each sampling group</td><td>${DAY.rates.retentionCI ? `${pct(DAY.rates.retentionCI[0])}–${pct(DAY.rates.retentionCI[1])}` : "–"}</td></tr></table>
    ${bandTable()}
    <p class="note">FIFO and pro-rata matching give the same totals by construction; they differ only in which sold token gets credit. Top flows under each:</p>
    <table class="kv">${s.prorataTopPairs.slice(0, 5).map((p) => `<tr><td>${esc(sym(p.src))} → ${esc(sym(p.dst))}</td><td>${fmtUsd(p.fifoUsd)} FIFO · ${fmtUsd(p.prorataUsd)} pro-rata</td></tr>`).join("")}</table>`;
}

/** Wilson 95% interval for k of n. */
const wilson = (k, n) => {
  const z = 1.96, p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d, h = (z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
};

/** How often the buy could not have been paid without the sale: a direct test of the method's main assumption. */
function fundingNote(v) {
  const f = v.funding;
  const n = f ? f.needed + f.had : 0;
  if (!n) return "";
  const [lo, hi] = wilson(f.needed, n);
  const all = f.neededAll != null && f.neededAll !== f.needed
    ? ` Counting all of the sale's money as gone, even the part FIFO says earlier buys had already spent, ${f.neededAll} of ${n} (${pct(f.neededAll / n)}); the truth lies between the two.` : "";
  return `<p>A test of that assumption: had the sale not happened, could the wallet have paid for the buy from what it held just before it? In ${f.needed} of the ${n} confirmed pairs paid in SOL or a stablecoin (${pct(f.needed / n)}, 95% interval ${pct(lo)}–${pct(hi)}; pairs are drawn in proportion to dollars, so this is a dollar-weighted share), it could not: the sale's money paid for at least part of the buy.${all} In the rest the wallet held enough anyway, so "the proceeds bought it" is an attribution there, not a traced payment: the index then measures that the wallet's money went back into long-tail tokens, not that this sale caused this buy${f.unknown ? `. ${f.unknown} more were one transaction or paid in another asset and are not tested` : ""}.</p>`;
}

/** Long-tail sellers on the tape by trade count: where the bot line falls, and why most tape dollars sit past it. */
function bandTable() {
  const b = DAY.tape?.bands;
  if (!b?.length) return "";
  const tot = b.reduce((a, x) => a + x.exitUsd, 0) || 1;
  return `<h3>Where the bot line falls</h3>
    <p>Long-tail sellers on the day's pool tape, by how many transactions of $25 or more they made there. Wallets at 150 or more are set aside as automated before sampling; the few at the top move most of the tape's dollars, which is why bots hold most exit dollars but are a small share of sellers.</p>
    <table class="kv">${b.map((x) => `<tr><td>${x.to == null ? `${x.from}+` : `${x.from}–${x.to}`} trades${x.from >= 150 ? " (set aside as bots)" : ""}</td><td>${x.wallets.toLocaleString("en-US")} wallets · ${pct(x.exitUsd / tot)} of tape exit dollars</td></tr>`).join("")}</table>`;
}

// --- Your flow ---
$("#wallet-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const addr = $("#wallet-addr").value.trim();
  const out = $("#wallet-out");
  if (!addr) { out.innerHTML = `<p class="err">Paste a Solana address first.</p>`; return; }
  out.innerHTML = `<p class="note">Reading the last 7 days of trades for this wallet…</p>`;
  try {
    const r = await fetch(`api/wallet/${encodeURIComponent(addr)}`);
    // A static copy of the dashboard (no server) has no lookup endpoint: say so plainly.
    if (!(r.headers.get("content-type") ?? "").includes("json")) throw new Error("The wallet lookup runs on the Downstream server (npm start), which holds the CoinGecko key. This copy of the dashboard is static, so it can show the daily index but not look up a wallet.");
    const w = await r.json();
    if (!r.ok) throw new Error(w.error || "Lookup failed.");
    if (!w.exits) { out.innerHTML = `<p>This wallet sold no long-tail Solana tokens in the last 7 days (${w.trades} trades seen), so there is no flow to compare.</p>`; return; }
    // Compare at 24 hours: the open day if it is read that long, else the latest day that is.
    const day24 = (DAY.rates.horizonHours ?? 24) === 24 ? null : [...IDX.days].reverse().find((d) => (d.horizonHours ?? 24) === 24 && d.wallets >= 20);
    const crowd = day24 ? { retention: day24.retention, notRedeployed: Math.max(0, 1 - day24.redeployed - (day24.parked ?? 0)) } : DAY.rates;
    const crowdReload = day24 ? day24.reloadMin : DAY.reload.medianMinutes;
    out.innerHTML = `<div class="vs">
      <div><div class="k">Back into long-tail tokens</div><div class="v">${pct(w.retention)}</div><div class="c">crowd ${pct(crowd.retention)}</div></div>
      <div><div class="k">Median reload</div><div class="v">${mins(w.medianReloadMin)}</div><div class="c">crowd ${mins(crowdReload)}</div></div>
      <div><div class="k">Not redeployed onchain</div><div class="v">${pct(Math.max(0, 1 - w.redeployed - (w.parked ?? 0)))}</div><div class="c">crowd ${pct(crowd.notRedeployed)}</div></div>
    </div><p>Both read at 24 hours after each sale; the crowd is ${day24 ? dayLabel(day24.day) : dayLabel(DAY.day)}. ${w.exits} exits worth ${fmtUsdExact(w.exitUsd)} in the last 7 days${w.recentExits ? ` (${w.recentExits} more from the last 24 hours wait for their window to close)` : ""}${w.truncated ? " (very active wallet: only the most recent 1,500 trades were read)" : ""}. Biggest destinations: ${w.topDestinations.map((d) => `<a href="https://solscan.io/token/${esc(d.token)}" target="_blank" rel="noopener">${esc(d.symbol || d.token.slice(0, 6))}</a> ${fmtUsdExact(d.usd)}`).join(", ") || "none"}.</p>`;
  } catch (err) {
    out.innerHTML = `<p class="err">${esc(err.message)}</p>`;
  }
});
$("#connect").addEventListener("click", async () => {
  const p = window.phantom?.solana ?? window.solflare ?? window.solana;
  if (!p?.connect) { $("#wallet-out").innerHTML = `<p class="err">No Solana wallet extension found in this browser. Paste an address instead.</p>`; return; }
  try {
    const res = await p.connect();
    const key = (res?.publicKey ?? p.publicKey)?.toString();
    if (key) { $("#wallet-addr").value = key; $("#wallet-form").requestSubmit(); }
  } catch { $("#wallet-out").innerHTML = `<p class="err">The wallet did not share its address. Paste it instead.</p>`; }
});

$("#thread").addEventListener("click", async () => {
  const btn = $("#thread");
  try {
    const r = await fetch(`data/notes/${DAY.day}.thread.txt`, { cache: "no-cache" });
    if (!r.ok) throw new Error();
    await navigator.clipboard.writeText(await r.text());
    btn.textContent = "Thread copied";
  } catch { btn.textContent = "No thread for this day yet"; }
  setTimeout(() => (btn.textContent = "Copy X thread"), 2500);
});

// --- Share card (1200x675 PNG) ---
// Every block is placed from measured text, so nothing overlaps whatever the numbers or pool count.
$("#share").addEventListener("click", () => {
  const c = document.createElement("canvas");
  c.width = 1200; c.height = 675;
  const x = c.getContext("2d");
  const W = 1080, L = 60;
  x.fillStyle = "#edf1ef"; x.fillRect(0, 0, 1200, 675);
  x.strokeStyle = "#17818a"; x.lineWidth = 10; x.lineCap = "round";
  x.beginPath(); x.moveTo(60, 120); x.bezierCurveTo(300, 120, 300, 220, 560, 220); x.stroke();
  x.fillStyle = "#102a3a"; x.font = "700 34px Archivo, sans-serif"; x.fillText("Downstream", L, 80);
  const titleW = x.measureText("Downstream").width;
  x.font = "400 26px Archivo, sans-serif"; x.fillStyle = "#44606d";
  x.fillText(`Where Solana's exit money went, ${dayLabel(DAY.day)}${DAY.final ? "" : " (provisional)"}`, L + titleW + 24, 80);
  x.fillStyle = "#17818a"; x.font = "700 190px Archivo, sans-serif"; x.fillText(pct(DAY.rates.retention), L - 4, 390);
  const body = showDollars()
    ? `of the ${fmtUsd(DAY.coverage.exitUsdWeighted)} non-bot sellers on ${onPools()} took out of long-tail tokens was back in long-tail tokens ${horizon()}.`
    : `of the money non-bot sellers on ${onPools()} took out of long-tail tokens was back in long-tail tokens ${horizon()}.`;
  // Largest body size whose lines end above the footer.
  let size = 40, rows;
  for (; size >= 26; size -= 2) {
    x.font = `500 ${size}px Literata, Georgia, serif`;
    rows = lines(x, body, W);
    if (440 + (rows.length - 1) * size * 1.25 <= 560) break;
  }
  x.fillStyle = "#102a3a";
  rows.forEach((row, i) => x.fillText(row, L, 440 + i * size * 1.25));
  const t = DAY.tape, cuts = (DAY.sensitivity?.botCutoffs ?? []).map((b) => b.retention), ci = DAY.rates.retentionCI;
  x.font = "400 22px Archivo, sans-serif"; x.fillStyle = "#44606d";
  const foot1 = `Median reload ${mins(DAY.reload.medianMinutes)}, ${pct(DAY.rates.byClass.stock, 1)} into tokenized stocks, ${DAY.coverage.wallets.toLocaleString("en")} sellers followed`;
  x.fillText(foot1, L, 610);
  x.fillText(`Bots and market makers (${pct(t.exitUsd ? t.botExitUsd / t.exitUsd : 0)} of tape exit dollars) set aside${ci ? `; sampling ${pct(ci[0])}–${pct(ci[1])}` : ""}${cuts.length > 1 ? `, bot rule ${pct(Math.min(...cuts))}–${pct(Math.max(...cuts))}` : ""}`, L, 642, W);
  // The credit goes right of the first footer line, or top right when that line is too long.
  const credit = "Data: CoinGecko API";
  x.textAlign = "right";
  x.fillText(credit, L + W, x.measureText(foot1 + credit).width + 40 <= W ? 610 : 130);
  const a = document.createElement("a");
  a.download = `downstream-${DAY.day}.png`; a.href = c.toDataURL("image/png"); a.click();
});
/** Words of `text` broken into lines no wider than maxW in the context's current font. */
function lines(ctx, text, maxW) {
  const out = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && ctx.measureText(line + " " + word).width > maxW) { out.push(line); line = word; }
    else line = line ? line + " " + word : word;
  }
  if (line) out.push(line);
  return out;
}

let resizeT;
addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(() => DAY && (renderRiver(), renderLag(), renderHistory()), 200); });
init();
