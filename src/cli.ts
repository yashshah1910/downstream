// Command line entry: collect | loop | follow | build | verify | status
import { openDb } from "./db.ts";
import { backfillDay, cycle, dayHours, settleDay } from "./collect.ts";
import { hasProKey, ROOT } from "./config.ts";
import { gtLimiter, proLimiter } from "./onchain.ts";
import { sleep } from "./http.ts";
import { runFollow } from "./follow.ts";
import { refreshTokenizedAssets } from "./rwa.ts";
import { addDays, dayOf } from "./days.ts";
import { buildDay, writeSnapshot, fearGreed, OUT, tapeHoles } from "./build.ts";
import { writeNote } from "./report.ts";
import { mkdirSync, writeFileSync, readFileSync, copyFileSync } from "node:fs";
import { resolve } from "node:path";

const log = (s: string) => console.log(`${new Date().toISOString()} ${s}`);
const cmd = process.argv[2] ?? "status";
const db = openDb();

function recordRun(kind: string, started: number, inserted: number, note: string) {
  db.prepare("INSERT INTO runs (kind, started, finished, calls, inserted, note) VALUES (?, ?, ?, ?, ?, ?)")
    .run(kind, started, Math.floor(Date.now() / 1000), gtLimiter.calls + proLimiter.calls, inserted, note);
}

async function collectOnce(budgetSec: number) {
  const started = Math.floor(Date.now() / 1000);
  const callsBefore = gtLimiter.calls + proLimiter.calls;
  const r = await cycle(db, budgetSec, log);
  const calls = gtLimiter.calls + proLimiter.calls - callsBefore;
  if (r.polled === 0 && r.errors === 0) return r; // idle: nothing was due, keep the log and runs table quiet
  log(`cycle: polled=${r.polled} inserted=${r.inserted} errors=${r.errors} calls=${calls} mode=${hasProKey() ? "pro" : "keyless"}`);
  recordRun("collect", started, r.inserted, `polled=${r.polled} errors=${r.errors}`);
  return r;
}

async function main() {
  switch (cmd) {
    case "collect":
      await collectOnce(Number(process.argv[3] ?? 240));
      break;
    case "loop": {
      // Two cooperative loops in one process: the pool tape, and (with a Pro key) wallet follow-ups.
      const tape = (async () => {
        for (;;) {
          try {
            const r = await collectOnce(300);
            if (r.polled === 0) await sleep(60_000);
          } catch (e) {
            log(`tape error: ${(e as Error).message}`);
            await sleep(60_000);
          }
        }
      })();
      const follow = (async () => {
        if (!hasProKey()) return;
        for (;;) {
          try {
            const today = dayOf(Date.now() / 1000);
            // Settle the ended days' tape first (cheap once done), so sampling sees every seller.
            for (const d of [addDays(today, -1), addDays(today, -2)]) await settleDay(db, d, log);
            const calls = await runFollow(db, [addDays(today, -2), addDays(today, -1)], log);
            if (calls) log(`follow: ${calls} calls`);
          } catch (e) {
            log(`follow loop error: ${(e as Error).message}`);
          }
          await sleep(15 * 60_000);
        }
      })();
      await Promise.all([tape, follow]);
      break;
    }
    case "follow": {
      // npm run follow -- [day] [--force] [--max N]
      const args = process.argv.slice(3);
      const day = args.find((a) => /^\d{4}-\d{2}-\d{2}$/.test(a)) ?? addDays(dayOf(Date.now() / 1000), -1);
      const maxIdx = args.indexOf("--max");
      const max = maxIdx >= 0 ? Number(args[maxIdx + 1]) : Infinity;
      const calls = await runFollow(db, [day], log, args.includes("--force"), max);
      log(`follow ${day}: ${calls} calls`);
      break;
    }
    case "backfill": {
      // npm run backfill -- 2026-12-08 2026-12-09 [--pools addr,addr | --holes]
      // --holes re-fetches, for the whole day, every busy pool whose tape starts late or pauses (tapeHoles).
      const args = process.argv.slice(3);
      const pi = args.indexOf("--pools");
      for (const day of args.filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a))) {
        const only = pi >= 0 ? new Set(args[pi + 1].split(","))
          : args.includes("--holes") ? new Set(tapeHoles(db, day).map((h) => h.pool)) : undefined;
        if (only && !only.size) { log(`backfill ${day}: no holes`); continue; }
        log(`backfill ${day}: ${await backfillDay(db, day, log, only)} trades`);
      }
      break;
    }
    case "settle": {
      // npm run settle -- 2026-12-10 [--dry]: read every pool-hour of the day's frame not yet read to the end.
      for (const day of process.argv.slice(3).filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a))) {
        const h = dayHours(db, day);
        log(`settle ${day}: ${h.filter((x) => x.verified).length} of ${h.length} pool-hours read to the end`);
        if (!process.argv.includes("--dry")) await settleDay(db, day, log);
      }
      break;
    }
    case "build": {
      // npm run build -- [day ...] [--refresh-classes]   (default: the last 3 days)
      const today = dayOf(Date.now() / 1000);
      if (process.argv.includes("--refresh-classes")) await refreshTokenizedAssets(db, log, true);
      const days = process.argv.slice(3).filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a));
      for (const day of days.length ? days : [addDays(today, -2), addDays(today, -1), today]) {
        const snap = await buildDay(db, day);
        if (!snap) { log(`build ${day}: no followed wallets yet`); continue; }
        writeSnapshot(snap, await fearGreed());
        const idx = JSON.parse(readFileSync(resolve(OUT, "index.json"), "utf8"));
        // The previous final day; writeNote compares like with like (the same window) or not at all.
        const prev = idx.days.filter((d: any) => d.day < day && d.wallets >= 20 && d.final).at(-1) ?? null;
        const note = writeNote(snap, prev);
        mkdirSync(resolve(OUT, "notes"), { recursive: true });
        writeFileSync(resolve(OUT, "notes", `${day}.md`), note.markdown);
        writeFileSync(resolve(OUT, "notes", `${day}.thread.txt`), note.thread.join("\n\n---\n\n") + "\n");
        const r = snap.rates;
        log(`build ${day}: wallets=${snap.coverage.wallets} exits=$${Math.round(snap.coverage.exitUsdWeighted)} redeployed=${(r.redeployed * 100).toFixed(1)}% retention=${(r.retention * 100).toFixed(1)}% reload=${snap.reload.medianMinutes?.toFixed(1)}m final=${snap.final}`);
      }
      // Ship the method note with the snapshots so a static copy of web/ is self-contained.
      copyFileSync(resolve(ROOT, "docs/METHODS.md"), resolve(OUT, "METHODS.md"));
      break;
    }
    case "notes": {
      // npm run notes -- day ...: rewrite the daily notes from the saved snapshots (no API calls, no rebuild).
      const idx = JSON.parse(readFileSync(resolve(OUT, "index.json"), "utf8"));
      for (const day of process.argv.slice(3).filter((a) => /^\d{4}-\d{2}-\d{2}$/.test(a))) {
        const snap = JSON.parse(readFileSync(resolve(OUT, "days", `${day}.json`), "utf8"));
        const prev = idx.days.filter((d: any) => d.day < day && d.wallets >= 20 && d.final).at(-1) ?? null;
        const note = writeNote(snap, prev);
        writeFileSync(resolve(OUT, "notes", `${day}.md`), note.markdown);
        writeFileSync(resolve(OUT, "notes", `${day}.thread.txt`), note.thread.join("\n\n---\n\n") + "\n");
        log(`notes ${day}: written`);
      }
      break;
    }
    case "status": {
      const q = (sql: string) => db.prepare(sql).get() as any;
      const t = q("SELECT COUNT(*) n, COUNT(DISTINCT wallet) w, MIN(ts) a, MAX(ts) b FROM trades");
      const p = q("SELECT COUNT(*) n, SUM(polls) polls, SUM(saturated) sat FROM pools WHERE polls > 0");
      console.log({
        mode: hasProKey() ? "pro (Analyst key present)" : "keyless (GeckoTerminal public API)",
        trades: t.n, wallets: t.w,
        from: t.a ? new Date(t.a * 1000).toISOString() : null, to: t.b ? new Date(t.b * 1000).toISOString() : null,
        poolsPolled: p.n, polls: p.polls, saturatedPolls: p.sat,
      });
      break;
    }
    default:
      console.error(`unknown command: ${cmd}`);
      process.exit(2);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
