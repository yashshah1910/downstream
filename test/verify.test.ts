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
const solTx = (pre: number, post: number, fee = 5000) => ({
  transaction: { message: { accountKeys: [{ pubkey: "w", signer: true }] } },
  meta: { fee, preBalances: [pre * 1e9], postBalances: [post * 1e9], preTokenBalances: [], postTokenBalances: [] },
});

test("funding: a buy bigger than the wallet's money before the sale needed the proceeds", () => {
  // Held 0.2 SOL before selling; the sale brought 1 SOL; the buy spent 1 SOL.
  assert.equal(fundingOf(solTx(0.2, 1.2), solTx(1.2, 0.2), false), "needed");
  // Held 5 SOL before selling: it could have paid for the 1 SOL buy without the sale.
  assert.equal(fundingOf(solTx(5, 6), solTx(6, 5), false), "had");
  assert.equal(fundingOf(solTx(5, 6), solTx(6, 5), true), null, "one transaction: no separate before and after");
  assert.equal(fundingOf(solTx(5, 6), solTx(6, 6.0001), false), null, "the buy spent no money token");
});

test("funding: a stablecoin buy is compared in that stablecoin", () => {
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const bal = (n: number) => [{ owner: "w", mint: USDC, uiTokenAmount: { uiAmount: n, amount: String(n) } }];
  const sell = { ...solTx(3, 3), meta: { ...solTx(3, 3).meta, preTokenBalances: bal(50), postTokenBalances: bal(250) } };
  const buy = { ...solTx(3, 3), meta: { ...solTx(3, 3).meta, preTokenBalances: bal(250), postTokenBalances: bal(50) } };
  assert.equal(fundingOf(sell, buy, false), "needed", "200 USDC spent, 50 held before; the 3 SOL does not count");
  assert.equal(balanceBefore(sell, ["w"], USDC), 50);
  assert.equal(balanceBefore(sell, ["w"], SOLM), 3);
});
