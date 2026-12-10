// Command line entry: collect | loop | follow | build | verify | status
import { openDb } from "./db.ts";
import { cycle } from "./collect.ts";
import { hasProKey } from "./config.ts";
import { gtLimiter, proLimiter } from "./onchain.ts";
import { sleep } from "./http.ts";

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
  log(`cycle: polled=${r.polled} inserted=${r.inserted} errors=${r.errors} calls=${calls} mode=${hasProKey() ? "pro" : "keyless"}`);
  recordRun("collect", started, r.inserted, `polled=${r.polled} errors=${r.errors}`);
  return r;
}

async function main() {
  switch (cmd) {
    case "collect":
      await collectOnce(Number(process.argv[3] ?? 240));
      break;
    case "loop":
      for (;;) {
        try {
          const r = await collectOnce(300);
          if (r.polled === 0) await sleep(20_000);
        } catch (e) {
          log(`loop error: ${(e as Error).message}`);
          await sleep(60_000);
        }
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
