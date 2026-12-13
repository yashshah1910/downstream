// SQLite storage (node:sqlite, no native deps). Designed to read little:
// every hot query is served by an index on (wallet, ts) or (ts).
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { config } from "./config.ts";

export type Db = DatabaseSync;

export function openDb(path = config.dbPath): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 10000;

    CREATE TABLE IF NOT EXISTS trades (
      id          TEXT PRIMARY KEY,      -- GeckoTerminal trade id (stable across endpoints)
      source      TEXT NOT NULL,         -- 'pool' (pool tape) | 'wallet' (wallet follow) | 'token' (token range)
      pool        TEXT NOT NULL,
      dex         TEXT,
      ts          INTEGER NOT NULL,      -- block time, unix seconds
      block       INTEGER,
      tx          TEXT NOT NULL,
      wallet      TEXT NOT NULL,         -- tx_from_address
      kind        TEXT NOT NULL,         -- 'buy' | 'sell' relative to the pool's base token
      from_token  TEXT NOT NULL,
      to_token    TEXT NOT NULL,
      from_amt    REAL,
      to_amt      REAL,
      usd         REAL NOT NULL,
      anomalous   INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS trades_wallet_ts ON trades(wallet, ts);
    CREATE INDEX IF NOT EXISTS trades_ts ON trades(ts);

    CREATE TABLE IF NOT EXISTS pools (
      address      TEXT PRIMARY KEY,
      name         TEXT,
      dex          TEXT,
      base_token   TEXT,
      quote_token  TEXT,
      reserve_usd  REAL,
      vol24_usd    REAL,
      fdv_usd      REAL,
      created_at   INTEGER,
      first_seen   INTEGER,
      last_seen    INTEGER,      -- last time a universe refresh listed it
      last_polled  INTEGER,
      last_trade_ts INTEGER,
      range_to     INTEGER,      -- tape is complete for this pool up to here (range polling)
      due_at       INTEGER NOT NULL DEFAULT 0, -- next poll time (adaptive to the pool's trade rate)
      polls        INTEGER NOT NULL DEFAULT 0,
      saturated    INTEGER NOT NULL DEFAULT 0  -- polls where all 300 returned trades were new (gap risk)
    );

    CREATE TABLE IF NOT EXISTS tokens (
      address     TEXT PRIMARY KEY,
      symbol      TEXT,
      name        TEXT,
      fdv_usd     REAL,
      mcap_usd    REAL,
      launchpad   TEXT,
      class       TEXT,          -- overrides; usually derived at build time
      gt_categories TEXT,
      coingecko_id TEXT,
      updated_at  INTEGER
    );

    CREATE TABLE IF NOT EXISTS follows (
      wallet     TEXT NOT NULL,
      day        TEXT NOT NULL,     -- UTC day of the exits being followed
      status     TEXT NOT NULL,     -- 'partial' (window still open) | 'done' | 'bot'
      rows       INTEGER,
      pages      INTEGER,
      fetched_at INTEGER,
      fetched_until INTEGER,
      PRIMARY KEY (wallet, day)
    );

    CREATE TABLE IF NOT EXISTS runs (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      kind      TEXT NOT NULL,
      started   INTEGER NOT NULL,
      finished  INTEGER,
      calls     INTEGER,
      inserted  INTEGER,
      note      TEXT
    );

    -- Tape windows a backfill could not finish (page cap hit): the tape is incomplete there for that pool.
    CREATE TABLE IF NOT EXISTS tape_verified (  -- pool-hours a range fetch read to the end: a lull there is real
      pool     TEXT NOT NULL,
      from_ts  INTEGER NOT NULL,
      PRIMARY KEY (pool, from_ts)
    );
    CREATE TABLE IF NOT EXISTS tape_gaps (
      pool     TEXT NOT NULL,
      from_ts  INTEGER NOT NULL,
      to_ts    INTEGER NOT NULL,
      rows     INTEGER,
      recorded_at INTEGER NOT NULL,
      PRIMARY KEY (pool, from_ts)
    );

    CREATE TABLE IF NOT EXISTS verifications (
      sell_tx   TEXT NOT NULL,
      buy_tx    TEXT NOT NULL,
      wallet    TEXT NOT NULL,
      ok        INTEGER NOT NULL,
      detail    TEXT,
      checked_at INTEGER NOT NULL,
      version   INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (sell_tx, buy_tx)
    );
  `);
  // Columns added after the first release of the schema; ALTER fails harmlessly once they exist.
  for (const sql of ["ALTER TABLE verifications ADD COLUMN version INTEGER NOT NULL DEFAULT 1",
    "ALTER TABLE verifications ADD COLUMN funding TEXT", "ALTER TABLE verifications ADD COLUMN funding_all TEXT"]) {
    try { db.exec(sql); } catch { /* already present */ }
  }
  return db;
}
