import { test } from "node:test";
import assert from "node:assert/strict";
import { amountMatches, balanceDelta, ownersMoving, signers } from "../src/verify.ts";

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
