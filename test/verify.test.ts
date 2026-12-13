import { test } from "node:test";
import assert from "node:assert/strict";
import { amountMatches, balanceBefore, balanceDelta, fundingOf, ownersMoving, signers } from "../src/verify.ts";

const tx = {
  transaction: { message: { accountKeys: [{ pubkey: "payer", signer: true }, { pubkey: "cosigner", signer: true }, { pubkey: "pool", signer: false }] } },
  meta: {
    preBalances: [2e9, 0, 0], postBalances: [3e9, 0, 0],
    preTokenBalances: [{ owner: "cosigner", mint: "MEME", uiTokenAmount: { uiAmount: 1000, amount: "1000" } }],
    postTokenBalances: [{ owner: "cosigner", mint: "MEME", uiTokenAmount: { uiAmount: 400, amount: "400" } }],
  },
};

test("balance changes are read across the whole signer set", () => {
  assert.deepEqual(signers(tx), ["payer", "cosigner"]);
  assert.equal(balanceDelta(tx, signers(tx), "MEME"), -600);
  assert.equal(balanceDelta(tx, ["payer"], "MEME"), 0, "the fee payer alone does not hold the tokens");
});

test("onchain amounts must match the reported trade within 2%", () => {
  assert.equal(amountMatches(-600, 600), true);
  assert.equal(amountMatches(-600, 610), true);
  assert.equal(amountMatches(-600, 700), false);
  assert.equal(amountMatches(-600, null), null, "no reported amount: not checked");
});

test("a reported amount moving in a non-signer's account is found (smart-wallet setups)", () => {
  assert.deepEqual(ownersMoving(tx, "MEME", 600, ["payer"], -1), ["cosigner"]);
  assert.deepEqual(ownersMoving(tx, "MEME", 600, ["payer"], 1), [], "the cosigner's balance fell, it did not rise");
  assert.deepEqual(ownersMoving(tx, "MEME", 600, signers(tx), -1), []);
});

const SOLM = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** A transaction where the trader "w" (and a co-signing relayer "r" holding 100 SOL) goes from pre to post SOL. */
const solTx = (pre: number, post: number, opts: { fee?: number; tokens?: any[]; preTokens?: any[] } = {}) => ({
  transaction: { message: { accountKeys: [{ pubkey: "w", signer: true }, { pubkey: "r", signer: true }] } },
  meta: { fee: opts.fee ?? 5000, preBalances: [pre * 1e9, 100e9], postBalances: [post * 1e9, 100e9], preTokenBalances: opts.preTokens ?? [], postTokenBalances: opts.tokens ?? [] },
});
const E = { wallet: "w", dst: "MEMEB", sameTx: false };
const fund = (...a: Parameters<typeof fundingOf>) => fundingOf(...a)?.unspent ?? null;
const held = [{ owner: "w", mint: "MEMEB", uiTokenAmount: { uiAmount: 5, amount: "5" } }]; // already holds the token: no rent

test("funding: without the sale's proceeds, could the wallet have paid for the buy?", () => {
  // Held 0.2 SOL; the sale brought 1 SOL; the buy spent 1 SOL.
  assert.equal(fund(solTx(0.2, 1.2), solTx(1.2, 0.2, { preTokens: held }), E), "needed");
  // Held 5 SOL: it could have paid for the 1 SOL buy anyway.
  assert.equal(fund(solTx(5, 6), solTx(6, 5, { preTokens: held }), E), "had");
  // 3 SOL arrived from elsewhere between the sale and the buy: the buy did not need the sale.
  assert.equal(fund(solTx(0.2, 1.2), solTx(4.2, 3.2, { preTokens: held }), E), "had");
  // Held 5, sold for 1, then spent 5.1 elsewhere: by the buy, only the sale's money was left.
  assert.equal(fund(solTx(5, 6), solTx(0.9, 0.1, { preTokens: held }), E), "needed");
  assert.equal(fund(solTx(5, 6), solTx(6, 5), { ...E, sameTx: true }), null, "one transaction: no before and after");
  assert.equal(fund(solTx(5, 6), solTx(6, 6 - 0.000005, { preTokens: held }), E), null, "no money spent beyond the fee (paid in another asset): not tested");
});

test("funding: the relayer's SOL does not count, and rent only when the buy opens an account", () => {
  // The co-signer's 100 SOL would make every buy look affordable if signer balances were pooled.
  assert.equal(fund(solTx(0.1, 0.6), solTx(0.6, 0.1, { preTokens: held }), E), "needed");
  // Held 0.01 SOL, sold for 0.01, and the buy took 0.011: 0.00204 of it was a new account's rent, so the token
  // itself cost under 0.01, which the wallet had anyway. Without a new account, the whole 0.011 bought the token.
  assert.equal(fund(solTx(0.01, 0.02), solTx(0.02, 0.009), E), "had");
  assert.equal(fund(solTx(0.01, 0.02), solTx(0.02, 0.009, { preTokens: held }), E), "needed");
});

test("funding: a stablecoin buy is compared in that stablecoin", () => {
  const bal = (n: number) => [{ owner: "w", mint: USDC, uiTokenAmount: { uiAmount: n, amount: String(n) } }];
  const sell = solTx(3, 3, { preTokens: bal(50), tokens: bal(250) });
  const buy = solTx(3, 3, { preTokens: [...bal(250), ...held], tokens: bal(50) });
  assert.equal(fund(sell, buy, E), "needed", "200 USDC spent, 50 without the sale; the 3 SOL does not count");
  // Sold into USDC, bought with SOL: any conversion in between is not traced, so the pair is not tested.
  assert.equal(fund(sell, solTx(1.2, 0.2, { preTokens: held }), E), null);
  // A sale whose proceeds were dust or not money at all: not tested.
  assert.equal(fund(solTx(3, 3), solTx(1.2, 0.2, { preTokens: held }), E), null);
  // A buy that spent two kinds of money: not tested.
  assert.equal(fund(solTx(0.2, 1.2), solTx(1.2, 0.2, { preTokens: [...bal(250), ...held], tokens: bal(50) }), E), null);
  assert.equal(balanceBefore(sell, ["w"], USDC), 50);
  assert.equal(balanceBefore(sell, ["w"], SOLM), 3);
});

test("funding: proceeds already spent on earlier buys are bounded both ways", () => {
  // Held 0.5 SOL; the sale brought 1 SOL; an earlier buy took 0.6 of it (FIFO left 40%); this buy spends 0.6 from 0.9.
  const sell = solTx(0.5, 1.5), buy = solTx(0.9, 0.3, { preTokens: held });
  // Counting only the unspent 0.4: without the sale it would have held 0.5, enough for 0.6? No: 0.6 > 0.5.
  assert.deepEqual(fundingOf(sell, buy, { ...E, left: 0.4 }), { unspent: "needed", all: "needed" });
  // Held 2.5 before; this buy spends 0.6 out of 2.9. All proceeds gone: 1.9 left; unspent only: 2.5.
  const r = fundingOf(solTx(2.5, 3.5), solTx(2.9, 2.3, { preTokens: held }), { ...E, left: 0.4 });
  assert.deepEqual(r, { unspent: "had", all: "had" });
  // Held 0.6 SOL after spending: subtracting all proceeds (1) says needed; subtracting the unspent 0.4 says had.
  assert.deepEqual(fundingOf(solTx(0.5, 1.5), solTx(1.0, 0.4, { preTokens: held }), { ...E, left: 0.4 }), { unspent: "had", all: "needed" });
});
