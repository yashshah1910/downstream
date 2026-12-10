// Local server: the static dashboard (web/) plus two small JSON routes.
// The CoinGecko key never reaches the browser; only /api/wallet uses it, server-side.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve, extname, normalize } from "node:path";
import { ROOT, hasProKey } from "./config.ts";
import { openDb } from "./db.ts";
import { walletFlow } from "./wallet.ts";

const WEB = resolve(ROOT, "web");
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || "127.0.0.1";
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".md": "text/markdown; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".csv": "text/csv; charset=utf-8",
};
const db = existsSync(resolve(ROOT, "data/downstream.sqlite")) ? openDb() : null;

/** decodeURIComponent that returns null for malformed escapes (a stray %) instead of throwing. */
const decode = (s: string): string | null => { try { return decodeURIComponent(s); } catch { return null; } };

const send = (res: any, status: number, body: string | Buffer, type = "application/json; charset=utf-8") => {
  res.writeHead(status, { "content-type": type, "cache-control": "no-cache", "x-content-type-options": "nosniff" });
  res.end(body);
};

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname.startsWith("/api/wallet/")) {
      if (!hasProKey() || !db) return send(res, 503, JSON.stringify({ error: "Wallet lookups need COINGECKO_API_KEY in .env (Analyst plan). The rest of the dashboard works without it." }));
      const addr = decode(url.pathname.slice("/api/wallet/".length));
      if (addr === null) return send(res, 400, JSON.stringify({ error: "That is not a Solana address." }));
      try { return send(res, 200, JSON.stringify(await walletFlow(db, addr))); }
      catch (e: any) { return send(res, e.status ?? 502, JSON.stringify({ error: e.status === 400 ? e.message : "CoinGecko did not return this wallet's trades. Try again in a minute." })); }
    }
    if (url.pathname === "/api/today.json") {
      const idx = JSON.parse(await readFile(resolve(WEB, "data/index.json"), "utf8"));
      return send(res, 200, await readFile(resolve(WEB, `data/days/${idx.latest}.json`)));
    }
    if (/^\/docs\/[A-Za-z0-9_-]+\.md$/.test(url.pathname)) {
      const f = resolve(ROOT, "." + url.pathname);
      if (existsSync(f)) return send(res, 200, await readFile(f), "text/plain; charset=utf-8");
    }
    const decoded = decode(url.pathname);
    if (decoded === null) return send(res, 400, "Bad request", "text/plain");
    let path = normalize(decoded).replace(/^(\.\.[/\\])+/, "");
    if (path === "/" || path.startsWith("/t/")) path = "/index.html";
    const file = resolve(WEB, "." + path);
    if (!file.startsWith(WEB) || !existsSync(file)) return send(res, 404, "Not found", "text/plain");
    send(res, 200, await readFile(file), TYPES[extname(file)] ?? "application/octet-stream");
  } catch (e) {
    send(res, 500, JSON.stringify({ error: (e as Error).message }));
  }
}).listen(PORT, HOST, () => console.log(`Downstream dashboard: http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}`));
