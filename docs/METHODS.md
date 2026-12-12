# Methods: how sellers are matched to what they buy next

Downstream answers one question each day: **of the dollars that sellers took out of long-tail Solana tokens, how much was back in long-tail tokens within 24 hours, and where did it go?** This note explains how that number is made, what it includes, and what it leaves out.

## 1. The sampling frame: the pool tape

Every 15 minutes the collector pulls all trades of at least $25 from each pool in a *monitored universe*, using CoinGecko's `GET /onchain/networks/solana/pools/{pool}/trades/range` with a cursor. The range endpoint starts where the last poll stopped, so the tape has no gaps.

The universe is refreshed every 30 minutes. It holds the top Solana pools by 24-hour volume plus trending pools (`/onchain/networks/solana/pools`, `/trending_pools`): about 160 at a time, and more over a day as pools come and go. Pools where both sides are money (SOL/USDC) are skipped.

**Settling the tape.** Live polling reads each pool every 15 minutes, but a restart, a pool that falls hours behind or a pool listed late can leave stretches unread. So once a day ends, the collector *settles* it: every pool listed at any time during the day, or with tape trades that day, is read for every hour of the day since its creation, one hour at a time, and each hour a fetch reads to the end is recorded (`tape_verified`). The day's frame is therefore "pools that were among the busiest at some point that day, read for the whole day". Each snapshot reports, under `source.completeness`, how many pool-hours were read end to end, and an independent check: of the $25+ trades that followed sellers made in those pools, found through their own wallet histories, the share also on the pool tape. A trade a wallet history shows but the tape lacks is a trade the tape missed. Before settling, live polling had dropped trades on the days it covered: 92% of followed sellers' trades were on 10 Dec's tape and 86% (59% of the dollars) on 11 Dec's, from polls that stopped at a whole minute and pools that fell behind. Settling added 535k trades to 10 Dec and 341k to 11 Dec and none to 9 Dec, which was backfilled hour by hour. All three days now read 100% on both checks (1,181, 3,285 and 5,629 pool-hours; 35,657, 81,761 and 143,408 followed trades), and the sellers the settle uncovered were sampled and followed before the rebuild. The headline moved little: 10 Dec from 69.5% to 69.8%.

A **seller** on day D is a wallet (the transaction signer, `tx_from_address`) that sold a long-tail token on the tape during D (UTC).

**What population the index describes.** The tape decides *who* is in the frame; the follow-up decides *what is counted*. Once a seller is in, every long-tail exit they made on day D counts, in any pool, monitored or not. So the index's exit dollars (for 9 Dec, about $15M weighted) are several times the same sellers' exits on the monitored tape (about $4.6M): it describes everything these people sold that day, not only what the tape saw. The headline reads "of the money non-bot sellers took out", and that is its exact scope: non-bot wallets that sold on a monitored pool, and all their long-tail exits that day.

**Who has been examined so far.** Within each day, sampled sellers are followed in a pseudo-random order (a hash of wallet and day), so the examined part of a stratum is a random subset of it; the unexamined sellers are missing at random within their stratum, which is what post-stratification assumes. (The first sellers of 9 and 10 Dec were followed in address order; addresses are themselves hashes, so that part is effectively random too.)

Backfilled days use the same range endpoint for the pools in the universe *at backfill time*. Tokens that had already died before then are missing, so backfilled days are flagged and drawn hollow on the history chart.

## 2. Which sellers are followed

Following every seller would cost too many API calls, so a stratified sample is drawn. The strata are set by the seller's long-tail exits on the tape that day:

| Stratum | Inclusion probability *p* |
|---|---|
| under $250 | 15% |
| $250 – $2.5k | 50% |
| $2.5k – $25k | 100% |
| over $25k | 100% |

Selection is deterministic: a wallet is in the sample when `sha256(wallet | day)` mapped to [0, 1) is below *p*. Because *p* only rises with size, a wallet sampled early in the day stays sampled if its exits grow. Weights start from **1/p** and are then post-stratified (below), so the published dollar figures estimate what *all* non-bot tape sellers did, not just the sample.

Some sampled sellers are not followed yet (the follow-up runs after the day ends, under a rate limit). Rather than letting them drop out of the totals, weights are post-stratified: in each stratum, every examined wallet (a followed person or a followed bot) stands for *N ÷ examined* sellers, where *N* is the exact number of that stratum's sellers on the tape (tape bots aside). Weights so add up to the known tape counts, the unfollowed sellers of a stratum are assumed to be bots at the rate seen among those examined, and sampling noise in how many wallets landed in the sample drops out. The coverage table shows sampled and followed counts per stratum, and **the headline states a dollar total only once 90% of sampled sellers are followed**; before that it states the retention rate alone.

**Automated wallets** are set aside and counted separately. On a typical day they make almost all of the exit dollars on the tape (95% on 9 Dec), which is why every figure is about non-bot sellers. That is a few wallets moving a lot: on 9 Dec about a hundred wallets with 1,000 or more tape transactions made about three quarters of the tape's long-tail exit dollars. The Method section shows long-tail tape sellers in trade-count bands, so the line's place can be checked. A wallet is automated with 150 or more transactions of $25+ on the tape in one day, or with 150 or more such transactions on day D in its full trade history (pro-rated while day D is still being fetched: 125 if only 20 hours are in). Both rules count transactions, not swap legs, so one routed swap counts once, and trades under $25 or flagged anomalous by CoinGecko don't count. A wallet whose follow-up passes 900 rows is set aside under every rule, because its history was not fetched in full. The follow-up keeps fetching up to 900 trades, so the Method section and the headline show retention with the follow-up pace set at 75, 150 (headline) and 450 trades a day. That range varies the follow-up rule only: the tape line stays at 150, because a wallet past it is never sampled, so nothing is known about where its money went. The pace moves retention by more than the sampling interval, which is why both ranges are shown. To save calls, a wallet whose first full pages cover at least three hours of trading at a pace that would reach 1,800 trades in the window is set aside early; one busy hour is never enough. The bot share of exit dollars counts tape bots in full plus the bots found among sampled wallets, weighted like everyone else. Market makers, arbitrage and sniper bots fall here. The coverage table shows how many there were and how much they sold.

## 3. Following a wallet

For each sampled seller, `GET /onchain/networks/solana/wallets/{address}/trades` (Analyst plan) returns every trade the wallet made from 00:00 UTC on day D to 24 hours after D ends. The window is fetched once the day is over and topped up once it closes, so each exit gets a full 24-hour follow-up. On day 1 we checked that this endpoint returns the same trade IDs as the pool tape for non-bot wallets, covers pump.fun bonding curves, PumpSwap, Raydium LaunchLab, Meteora DBC and other launchpads, and is about 3 minutes behind the chain.

## 4. Matching sales to purchases (FIFO proceeds tagging)

Each wallet's trades are processed in time order (`src/attribution.ts`).

1. **Transactions are netted first.** A Jupiter route shows up as several pool legs in one transaction. Tokens that go in and out of the same transaction within 10% are routing hops, not decisions, so `A → PUMP → SOL` becomes "sold A", and `SOL → X → SOL` (arbitrage) becomes nothing.
2. **Money** is SOL and USD stablecoins (USDC, USDT, USD1, PYUSD and others listed in `src/tokens.ts`).
3. **Selling a token for money opens a lot**: $X of proceeds tagged with the sold token and the time.
4. **Buying a token with money spends open lots, oldest first (FIFO).** Each spend is an *edge*: sold token → bought token, dollars, lag, and the two transaction signatures. Buys with no open lot are "fresh money" and are not counted.
5. **A direct token-to-token swap** is an edge with zero lag.
6. **Proceeds can pass through majors, liquid staking tokens and tokenized stocks.** Some long-tail tokens trade against WBTC, PUMP or a stock token (SC only trades against SPCXx) rather than SOL. Selling into such a pool parks the proceeds there; when the parked asset is later sold, the money keeps the original tag. Proceeds still in that asset when the window closes are **parked**: their own bucket, never a purchase of a major or a stock, never redeployed and never in the magnets or flows, since the seller's router, not the seller, chose the quote asset. Many apparent holds are not holds at all: the onward leg (cbBTC → USDC) ran through a pool CoinGecko does not index, while the same transaction still delivered SOL. When a transaction spends a money token it never received (USDC out, no USDC in) worth at least 75% of the pass-through asset, and another money token comes in, the pass-through asset is treated as sold on: the sale is an exit to money. At horizons under 24 hours, "parked" means proceeds not yet moved on.
7. **Money-to-money swaps** (SOL ↔ USDC) leave the tag untouched.
8. **A lot still unspent 24 hours after the sale** is closed as *not redeployed onchain*.

Spending proceeds before older cash is the main assumption, and it is generous to redeployment. Onchain verification measures how generous. For each confirmed pair paid in SOL or a stablecoin, it asks a counterfactual: without this sale's money, could the wallet have paid for the buy from what it held of that money just before the buy? It counts only the trader's own key, the money the buy actually spent (net of the network fee, and of account rent only when the buy opened a new token account), and the proceeds the sale added. Where that can be decided, the answer is no in 29 of 103 pairs (28%, 95% interval 20%–38%; 9 Dec 10 of 32, 10 Dec 10 of 22, 11 Dec 9 of 29): those buys could not have happened without the sale. In the rest the wallet held enough besides the proceeds, so "the proceeds bought it" is an attribution, not a traced payment. The index still measures something real for them: the sale added money to the wallet and the buy took about as much back into long-tail tokens, so the wallet's net position in long-tail tokens recovered either way. What it cannot say is that this sale caused that buy. Which open proceeds a buy spends first matters at day edges: with FIFO, a sale at 23:00 on day D, a sale at 01:00 on D+1 and a buy at 01:05 credit the buy to day D. So every day is also computed with LIFO (newest proceeds first), and the dashboard shows retention under both as a range. The pro-rata variant (each buy draws from all open lots in proportion) changes only which sold token gets the credit, and the dashboard shows the top pairs under it too.

## 5. Classes and the headline numbers

Destinations are classed in `src/tokens.ts` and `src/rwa.ts`:

- **Long tail**: everything not listed below. The index is about these tokens.
- **Same token**: buying back the token just sold.
- **Majors**: a fixed list (JUP, JTO, PYTH, RAY, BONK, WIF, WBTC, cbBTC, PUMP and others), and the Solana mint of any coin worth $1B or more on CoinGecko by market cap (bridged ZEC and wrapped NEAR, for example). A pool's FDV never makes a major: it is cheap to inflate on a thin float (a pump.fun "UNITED GOLD RESERVE" mint showed $1.2B) and it changes after the fact, which would reclassify past days.
- **Tokenized stocks & gold**: Solana mints of coins in CoinGecko's own categories: `tokenized-stock`, `xstocks-ecosystem`, `bstocks-ecosystem`, `prestocks-ecosystem`, `ondo-tokenized-assets`, `remora-markets-tokenized-rstocks`, `tokenized-pre-ipo-stocks`, `openstock-ecosystem` and `commodity-backed-stablecoin`. These are mapped through `/coins/markets?category=` and `/coins/list?include_platform=true`; about 640 mints.
- **LSTs**: JitoSOL, mSOL, bSOL, JupSOL, INF and others.
- **Money** (never a destination): SOL, USDC, USDT and the other listed quote stablecoins, plus every Solana mint of a coin in CoinGecko's `stablecoins` category (gold-backed coins stay under tokenized assets). Selling a memecoin for a stablecoin such as CASH is an exit, not a purchase.

Only exits of **long-tail** tokens made during day D count. With *w* = 1/p:

- **Trenches retention** = Σ w·(edges into long-tail or same token within 24h) ÷ Σ w·(long-tail exit proceeds). This is the headline.
- **Redeployment rate** = the same with edges into any token.
- **Parked** = proceeds still in a pool's quote asset at the horizon (see step 6).
- **Not redeployed onchain** = 1 − redeployment rate − parked.
- **Reload time** = for each exit with a long-tail redeployment, the minutes to the first one. The median is reported per exit (each weighted by w) and per dollar.
- **Magnets** = long-tail destinations ranked by weighted dollars in from *other* tokens (majors and stocks have their own views), with the number of wallets and source tokens. Magnets, feeders, pairs and the tokenized stocks list show a token only when at least **three different wallets** make it up; one wallet's trade is an anecdote.
- **Launchpad matrix** = the launchpad each sold token was launched on, against where its proceeds went. Origin comes from the vanity mint suffix when there is one (`…pump`, `…bonk`, `…BAGS`), so a graduated pump.fun token trading on Raydium stays pump.fun; otherwise from the pool's venue (`pool_dex`: Meteora DBC, LaunchLab, Moonit and others), else "Other DEX". "Loyalty" is reported as a comparison: the share of pump.fun sellers' money into *other* long-tail tokens (rebuys of the token sold are left out) that went to pump.fun tokens, against the same share for sellers from every other launchpad.
- **Winners vs losers** = an exit counts as a profit or a loss when the wallet's buys of that token appear earlier in the window. Average cost of those buys is compared with the sale proceeds, with the amount sold summed over every leg of the sale's transaction. Positions opened before the window are shown as their own group. Because profit and loss can only be known for same-window round trips, those two groups are same-day traders and should be compared with each other, not with the third group. Each group carries a bootstrap interval, and the dashboard states a difference only when both groups have at least 10 wallets and the intervals do not overlap.

**Provisional days.** Until 24 hours after a day ends, many exits have only part of their window observed. Counting them in full would call cut-off follow-ups "not redeployed". So every rate is measured at a horizon *H*, over the exits observed for at least *H*: the headline uses the longest of 24h, 12h, 6h and 1h that covers at least half the exit dollars, and says which. Each lag bucket (5m, 1h, 6h, 24h) is measured the same way, over the exits observed that long. A final day reports 24 hours over every exit.

**Uncertainty**: 95% intervals come from a bootstrap that resamples wallets (the sampling unit) 500 times, within each sampling stratum so every stratum keeps its size. The certainty strata (p = 100%) are resampled too, because not every sampled wallet in them has been followed; this makes the interval conservative. Each draw resamples every examined wallet of the stratum, bots and people with no long-tail exit included, so the share of the stratum that contributes varies from draw to draw as it would in a new sample; with fixed weights that variation would be left out. Retention is also shown with 1-hour and 6-hour windows, with newest-first (LIFO) matching, and at follow-up bot paces of 75 and 450 trades a day.

**Gross, not net.** Exit dollars are gross: a wallet that sells A, buys B and sells B the same day contributes both sales. Retention is a share of that gross flow.

## 6. What is excluded, and the known limits

- **Native SOL transfers** (for example a deposit to an exchange) are not visible to the trade endpoints. So unspent money is "not redeployed onchain", never "cashed out".
- **Trades under $25** are left off the tape (they don't make anyone a seller) and out of the bot count. A followed wallet's history is used in full, small trades included, since they are part of where its money went. Trades CoinGecko flags as anomalous (`is_anomalous`) are excluded everywhere.
- **Automated wallets** are excluded (see §2) and reported separately.
- **The tape only sees the monitored pools.** Sellers of tokens outside the ~160 pools monitored at the time are not in the frame, and only part of those trade in any one hour. A backfilled day is thinner still: it can only use the pools in the universe when the backfill ran, so pools that had died by then are missing. Each snapshot records its pool count, how many of them traded in each hour, any pool-hours the page cap cut short, and when live collection began (`source`), and the dashboard says so on that day (9 Dec: 64 pools, 42–60 of them trading in any one hour; 10 Dec: 176 pools, 72–87 an hour; 11 Dec: 182 pools, 80–97 an hour; after settling, every pool-hour on all three is read to the end). Their *destinations*, though, are fully observed, because the wallet follow-up covers every pool.
- **Hops through pools CoinGecko does not index.** A swap A → B whose B → SOL leg ran through an unindexed pool in the same transaction looks like a purchase of B. Onchain verification catches these: in the first 10 Dec sample, 2 of 50 sampled edges were of this kind (and one was a swap into the CASH stablecoin, since reclassified as money). So roughly 4–6% of edges may be routing artefacts.
- **Signer is not always the holder.** Some smart-wallet and trading-bot setups have one key sign while a program-owned account holds the tokens. CoinGecko reports the signer as the trader; onchain verification flags these (the reported amount moves, but in an account the signer does not own) and counts them as unconfirmed.
- **Wallet identity** is the transaction signer. Proceeds sent to a second wallet look like an exit with no redeployment.
- **Provisional days**: until 24 hours after a day ends, some exits have an incomplete window. The dashboard says what share of exit dollars is complete and labels the day *provisional*, and the note does not compare a provisional day with a final one. Measured over the exits already complete, a provisional reading runs high, because the exits complete first are the day's earliest and their sellers had the longest to buy again. Replaying the final days as they looked part-way: 9 Dec with 36% of exit dollars complete reads 79.2% and with 52% 77.7%, against a final 77.1%; 10 Dec with 41% complete reads 74.8%, with 54% 73.9% and with 78% 72.2%, against a final 69.8%. So a provisional figure should be read as up to about 5 points above where the day will land.
- **Different pool sets on different days**: 9 Dec's tape covers 64 pools, 10 Dec's 176. Restricting 10 Dec to sellers on 9 Dec's 64 pools gives 71.4% against 69.8% for all of 10 Dec: the wider frame accounts for under 2 of the 7.3 points between 9 and 10 Dec. Both checks can be re-run from the database (`walletInputs` and `computeDayIndex` in `src/build.ts` and `src/index.ts`).

## 7. Reproducing a number

```bash
npm run build -- 2026-12-11
```

This prints the headline numbers for that day and writes `web/data/days/2026-12-11.json`. Each top flow carries one real sell and buy transaction pair that can be opened on Solscan. The unit tests in `test/` build small hand-made wallets and check every rule above.
