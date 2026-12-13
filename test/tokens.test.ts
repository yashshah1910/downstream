import { test } from "node:test";
import assert from "node:assert/strict";
import { classify } from "../src/tokens.ts";

test("pool FDV never makes a major, launchpad mint or not", () => {
  assert.equal(classify("dzs7u3RWCYPg9d5qM9CaJsKso5c4nkKaT95P6Hspump", { symbol: "AU79", name: "UNITED GOLD RESERVE", fdvUsd: 1.17e9 }), "longtail");
  assert.equal(classify("Cb8EzQFYhWhMoaLhf5CX6DinBHHyUR95DT3buQ8FtfEN", { symbol: "AU79", name: "UNITED GOLD RESERVE", fdvUsd: 3.1e9 }), "longtail");
});

test("a CoinGecko $1B+ coin's mint is a major whatever its pool FDV", () => {
  assert.equal(classify("3ZLekZYq2qkZiSpnSvabjit34tUkjSwD1JFuW9as9wBG", { symbol: "wNEAR", name: "Wrapped NEAR fungible token", fdvUsd: 8e6, isMajor: true }), "major");
});

test("issuer names make tokenized stocks, except on launchpad mints", () => {
  // Backpack Securities mints CoinGecko's categories had not picked up on 11 Dec.
  assert.equal(classify("ANTBTZQ1EUuTxUs3tfeampxdqTWPHmwyJmcWj4xoAyNe", { symbol: "ANT", name: "Anthropic - Backpack Securities" }), "stock");
  assert.equal(classify("AMD8XwJXgQ9WV45Wyj9yFLejxzf2J6VM1PJY8bJEjeES", { symbol: "AMD", name: "Advanced Micro Devices (Backpack Securities)" }), "stock");
  assert.equal(classify("Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh", { symbol: "NVDAx", name: "NVIDIA xStock" }), "stock");
  assert.equal(classify("SPCXabc111111111111111111111111111111111111", { symbol: "SPACEX", name: "SpaceX PreStocks" }), "stock");
  // The issuer's name must close the token name: these are not issuer names.
  assert.equal(classify("GoLDabc111111111111111111111111111111111111", { symbol: "GBT", name: "Gold Backed Token" }), "longtail");
  assert.equal(classify("KiLLabc111111111111111111111111111111111111", { symbol: "XK", name: "xStock killer" }), "longtail");
  // A pump.fun copycat borrowing the issuer's name stays a memecoin.
  assert.equal(classify("9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFinpump", { symbol: "ANT", name: "Anthropic - Backpack Securities" }), "longtail");
});
