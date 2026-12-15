# Downstream

**Where Solana's exit money goes next.** Downstream follows the wallets that sell long-tail Solana tokens and shows, in dollars and minutes, what they buy with the proceeds: another memecoin, the same one again, a major, a tokenized stock, or nothing.

Every day it publishes one number you can quote, **trenches retention**: the share of dollars taken out of long-tail tokens that was back in long-tail tokens within 24 hours. Around it sit the views that explain the number:

- **Magnets and feeders.** The tokens that pull in other tokens' exit money, and the tokens being sold.
- **Top flows.** Each flow between two tokens comes with a real sell and buy pair you can open on Solscan.
- **Launchpad switching matrix.** pump.fun, bonk.fun, Bags, Meteora DBC, LaunchLab and others.
- **Memes into tokenized stocks.** Tokenized stocks are identified from CoinGecko's own categories, and from the issuer's name on the mint for newer listings the categories have not picked up yet.
- **Winners vs losers.** Whether sellers at a profit and sellers at a loss behave differently.
- **A page per token.** "Where did this token's sellers go?"
- **Your flow.** Your wallet's last 7 days, against the crowd.

Narrative trackers infer rotation from market-cap shares. Downstream watches it happen, wallet by wallet, across every long-tail token at once. It is not a single-token tracer.

**Who it is for, and what they decide with it**

- **Launchpad teams** read the switching matrix: how much of the money leaving their tokens stays on their launchpad, and which launchpad it leaks to.
- **Token teams and communities** open their token's page: where their sellers went, and whether a single rival token is draining them.
- **Traders** watch the magnets and the reload time: which token is absorbing other tokens' exit money today, and how fast money that leaves comes back.
- **Researchers and writers** quote the daily number with its interval, and post the daily note or the ready-made X thread. Every flow links a real sale and purchase.

![Today: the headline sentence and the river from launchpads to destinations](docs/screenshots/today.png)

| Flows with Solscan evidence | Launchpad switching, winners vs losers, stocks | Dark theme |
|---|---|---|
| ![Magnets, feeders and top flows](docs/screenshots/flows.png) | ![Launchpad matrix](docs/screenshots/launchpads.png) | ![Today in dark theme](docs/screenshots/today-dark.png) |

Screenshots: `npm start`, then `sh scripts/screenshots.sh` (macOS, headless Chrome).

## Run it

You need Node.js 22.18 or newer (the TypeScript runs directly, with no build step) and no other dependencies.

```bash
git clone <this repo> downstream && cd downstream
npm start
```

Open http://127.0.0.1:4173. The repository ships with snapshots in `web/data/`, so the dashboard works without any API key.

To collect your own data you need a CoinGecko API key on the Analyst plan or above, because the wallet-trades endpoint is Analyst-only:

```bash
cp .env.example .env               # then put your key in COINGECKO_API_KEY
npm run collector:start            # pool tape every 15 min; once a day ends, settle its tape, then follow its sellers
npm run collector:status           # is it running, last log lines (collector:stop to stop)
npm run backfill -- 2026-12-09     # optional: fill a past day (the range endpoints reach back 30 days)
npm run build                      # compute the last 3 days into web/data/
npm start
```

Other commands:

| Command | What it does |
|---|---|
| `npm run status` | How many trades, wallets and pools are stored |
| `npm run follow -- 2026-12-10 --force --max 200` | Follow sampled sellers of a day now, even if it has not ended (provisional) |
| `npm run settle -- 2026-12-10 [--dry]` | Read every pool-hour of an ended day that no fetch has read to the end yet (the collector does this itself) |
| `npm run build -- 2026-12-10` | Rebuild one day, including onchain verification of 50 edges |
| `npm test` | Unit tests for the attribution and index math |
| `npm run typecheck` | TypeScript check (run `npm install` first for the dev dependencies) |

Without a key, `npm run collect` still runs against the public GeckoTerminal API and records the pool tape. Following wallets needs the key.

The defaults stay far under the Analyst plan's 500 calls a minute: 15 a minute for the tape and at most 40 for follow-ups. Measured use is about 22k tape calls and 7k–10k follow-up calls a day, so about 30k a day. That suits a week-long run; running a whole month at that pace would come to about 900k calls, above the plan's 500k a month. For a month-long run, set `TAPE_RPM=6` in `.env` (about 9k tape calls a day), which keeps the total near 500k. A backfill of one past day costs a few thousand calls.

## How it works

```
pool tape (trades/range, every pool in the universe, no gaps)
   └─ sellers of long-tail tokens per UTC day
        └─ stratified, deterministic sample (weights 1/p)
             └─ each wallet's full trade history for the day + 24 h (wallet trades)
                  └─ transaction netting → FIFO proceeds tagging → sell→buy edges
                       └─ daily index, CIs, magnets, matrix … → web/data/*.json → dashboard
                       └─ 50 edges, drawn in proportion to dollars, re-checked on Solana
```

How sellers and their next buys are matched, what is excluded, and every assumption are covered in **[docs/METHODS.md](docs/METHODS.md)**. In short:

- Proceeds are tagged FIFO, within a 24-hour window. The pro-rata variant is shown as a check.
- Routing hops and arbitrage are netted out per transaction.
- Proceeds received in a pool's WBTC or PUMP quote keep their memecoin tag.
- Bots are set aside and counted separately.
- Money that leaves as native SOL is called "not redeployed onchain", never "cashed out".

## How CoinGecko API is used

CoinGecko onchain data drives the whole product. Every number on the dashboard comes from it.

| Endpoint | Used for |
|---|---|
| `GET /onchain/networks/solana/pools` (sorted by 24h volume), `/trending_pools` | The monitored pool universe, refreshed every 30 minutes |
| `GET /onchain/networks/solana/pools/{pool}/trades/range` | The gap-free pool tape: every trade of $25 or more, cursor-paged, plus backfill of past days |
| `GET /onchain/networks/solana/wallets/{address}/trades` (Analyst) | The core dataset: each sampled seller's complete trade history in the follow-up window, and the "your flow" lookup |
| `GET /onchain/networks/solana/tokens/multi/{addresses}` | Symbols, names and FDV for destination tokens (FDV is shown, never used to call a token a major: majors come only from CoinGecko's $1B+ market-cap list below) |
| `GET /coins/markets?category=…` (category ids fixed in `src/rwa.ts`), `GET /coins/markets?order=market_cap_desc`, `GET /coins/list?include_platform=true` | Tokenized stocks and gold: Solana mints of coins in CoinGecko's xStocks, Ondo, PreStocks, Remora, bStocks and tokenized-stock categories; stablecoins; and the Solana mints of $1B+ coins (majors, bridged ZEC included) |
| `GET /onchain/networks/solana/pools/{pool}/trades` | Keyless mode: the public GeckoTerminal tape |

Fields used: `tx_from_address`, `kind`, `from_token_address`, `to_token_address`, `volume_in_usd`, `from/to_token_amount`, `pool_dex` (which launchpad), `block_timestamp`, `tx_hash` and `is_anomalous`.

On day 1 we checked that wallet trades return the same trade IDs as the pool tape. They include pump.fun bonding-curve, PumpSwap, LaunchLab and Meteora DBC trades, and lag the chain by about 3 minutes. CoinGecko is credited wherever its data is shown.

## How Solana is used

- **The dataset is Solana onchain swap behaviour.** Every flow on the dashboard links to its two Solana transaction signatures on Solscan.
- **Onchain verification.** Each build re-fetches 50 edges, drawn reproducibly in proportion to their dollars, with `getTransaction` from a Solana RPC. It checks that the trader signed both transactions, that the sold token left the signer set in the sale and the bought token arrived in the purchase, and that both balance changes match the token amounts CoinGecko reported (within 2%). This confirms the trades themselves. That the sale's proceeds paid for the buy is the method's assumption, and verification tests it too: had the sale not happened, could the wallet have paid for the buy from what it held just before it? The dashboard gives the share of pairs where it could not, with an interval (METHODS §4). The dashboard shows the result (for example "47 of 50 sampled trades confirmed onchain") and lists each failure with its reason.
- **Wallet connection (read-only).** "Your flow" can fill in the address from Phantom, Solflare or any injected Solana wallet. Nothing is signed.

**Wallet addresses.** The snapshots name the wallets behind sampled trades, with links to their transactions. These are public onchain addresses, already visible on any explorer; Downstream adds no identity to them and stores no personal data. The "Your wallet" lookup runs on request; its result is cached in memory for a few minutes and never written to disk.

## Demo script (3 minutes)

Demo video: [Downstream in 2 minutes (YouTube)](https://youtu.be/1RDANVtnoGo)

| Time | On screen | Say |
|---|---|---|
| 0:00–0:15 | Today, headline sentence | "Yesterday, X% of the money non-bot sellers took out of Solana's long-tail tokens was back in long-tail tokens within 24 hours. A hundred dashboards show which sector grew. We followed the wallets." |
| 0:15–0:50 | The river, then the findings | Read the retention number and its interval. Trace the widest band (pump.fun → pump.fun). Point to "not redeployed onchain" and the median reload time. |
| 0:50–1:25 | Flows: click the top feeder | "Where did this token's sellers go?" Open one row's **sell** and **buy** on Solscan: the same wallet, minutes apart. Scroll to Method: "50 trade pairs, drawn in proportion to dollars, re-checked on Solana: signer, direction and amounts." |
| 1:25–1:50 | Launchpad matrix, magnets | Launchpad loyalty in one row. The strongest magnet, with how many wallets and source tokens fed it. |
| 1:50–2:15 | Winners vs losers, stocks | Do winners chase or cash out? What share of memecoin exit money crossed into tokenized stocks? |
| 2:15–2:40 | Your wallet | Connect or paste an address. You vs the crowd. Download the share card. |
| 2:40–3:00 | History chart, Method | The index day by day with its 95% band, the endpoints used, open JSON. Close on the headline number. |

## Repository map

| Path | What it holds |
|---|---|
| `src/collect.ts` | Pool universe, adaptive and range tape, backfill |
| `src/follow.ts`, `src/sample.ts` | Seller sampling and wallet follow-ups |
| `src/attribution.ts` | Transaction netting and FIFO / pro-rata proceeds tagging |
| `src/index.ts`, `src/stats.ts` | The daily index, bootstrap intervals and weighted medians |
| `src/build.ts`, `src/verify.ts`, `src/rwa.ts` | Snapshots, Solana verification and tokenized-asset classes |
| `src/server.ts`, `src/wallet.ts` | Local server and "your flow" |
| `web/` | The dashboard (d3, d3-sankey) and `web/data/` snapshots |
| `test/` | Unit tests on hand-built wallets |

## Built during the hackathon

Everything in this repository was written from 10 Dec 2026 for the CoinGecko × Superteam Long Tail hackathon (Analytics, Data & Media track).

Data: [CoinGecko API](https://www.coingecko.com/en/api). MIT licensed.
