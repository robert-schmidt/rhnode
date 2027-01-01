import { test } from "node:test";
import assert from "node:assert/strict";
import { mainPools, priceSwap, sides, unpaid } from "./prices.ts";
import { FLAP_CURVE_BEACON, NATIVE_ETH, USDG, WETH, clinkCurveId, makerPoolId } from "../chain/constants.ts";
const POOL = "0x" + "11".repeat(20);
const FLAP_ID = "0x" + "0".repeat(24) + "22".repeat(20); // a Flap curve id (constants.ts flapCurveId)

const TOKEN = "0x1111111111111111111111111111111111111111";
const Q96 = 2n ** 96n;
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) / b < 1e-9, `${a} vs ${b}`);

test("sides: the non-quote side is the token; ETH/USDG prices ETH; WETH/ETH and token/token are null", () => {
  assert.deepEqual(sides(TOKEN, WETH), { token: TOKEN, quote: WETH, tokenIs0: true });
  assert.deepEqual(sides(NATIVE_ETH, TOKEN), { token: TOKEN, quote: NATIVE_ETH, tokenIs0: false });
  assert.deepEqual(sides(WETH, USDG), { token: WETH, quote: USDG, tokenIs0: true });
  assert.equal(sides(NATIVE_ETH, WETH), null);
  assert.equal(sides(TOKEN, "0x2222222222222222222222222222222222222222"), null);
});

test("v3, token is token0 (18 dec) vs WETH: a buy is negative amount0 (pool paid out), price from sqrtPrice", () => {
  // sqrtPrice for 1 token = 0.0001 WETH (raw ratio 1e-4): sqrt(1e-4) = 0.01 → 0.01 · 2^96
  const p = priceSwap({ venue: "v3", pool: POOL, a0: "-5000000000000000000", a1: "600000000000000", sqrt: (Q96 / 100n).toString(), token0: TOKEN, token1: WETH }, 18, 3000)!;
  assert.equal(p.tokenDelta, 5n * 10n ** 18n, "trader received 5 tokens");
  assert.equal(p.quoteDelta, -6n * 10n ** 14n, "trader paid 0.0006 WETH ($1.80)");
  close(p.price, 1e-4);
  close(p.priceUsd, 0.3);
});

test("v4 amounts are trader-side; token as currency1 inverts the price; USDG has 6 decimals", () => {
  // currency0 = USDG, currency1 = token (6 vs 18 decimals). Pool raw price token1/token0 = 1e12 · 4 → 1 token = 0.25 USDG.
  const r = 2n * 10n ** 6n; // sqrt(4e12)
  const p = priceSwap({ venue: "v4", pool: POOL, a0: "-250000", a1: "1000000000000000000", sqrt: (r * Q96).toString(), token0: USDG, token1: TOKEN }, 18, 3000)!;
  assert.equal(p.tokenDelta, 10n ** 18n, "v4 positive amount1 = the trader received 1 token");
  close(p.price, 0.25);
  close(p.priceUsd, 0.25);
  close(p.usd, 0.25);
});

test("v2: execution price from the amounts; unknown decimals or no token moved → null", () => {
  const p = priceSwap({ venue: "v2", pool: POOL, a0: "2000000000000000000", a1: "-1000000000000000", sqrt: "0", token0: TOKEN, token1: WETH }, 18, null)!;
  assert.equal(p.tokenDelta, -2n * 10n ** 18n, "a sell: 2 tokens into the pool");
  close(p.price, 0.0005);
  assert.equal(p.usd, 0, "no ETH/USD known yet: usd unknown, not invented");
  assert.equal(priceSwap({ venue: "v2", pool: POOL, a0: "1", a1: "-1", sqrt: "0", token0: TOKEN, token1: WETH }, -1, 3000), null);
  assert.equal(priceSwap({ venue: "v3", pool: POOL, a0: "0", a1: "5", sqrt: Q96.toString(), token0: TOKEN, token1: WETH }, 18, 3000), null);
});

test("curve: execution price like v2 (0.05 ETH for 2.8059e7 tokens), a buy is +tokens to the trader", () => {
  const p = priceSwap({ venue: "curve", pool: POOL, a0: (-28059n * 10n ** 21n).toString(), a1: "50000000000000000", sqrt: "0", token0: TOKEN, token1: NATIVE_ETH }, 18, 3000)!;
  assert.equal(p.tokenDelta, 28059n * 10n ** 21n);
  close(p.price, 0.05 / 28_059_000);
  close(p.usd, 150);
});

test("bridges: a token/token pool is priced through the side with its own quote-asset price (two hops at most)", () => {
  const GME = "0x2222222222222222222222222222222222222222", NVDA = "0x3333333333333333333333333333333333333333";
  const b = new Map([[GME, { dec: 18, usd: 25, vol: 50_000 }], [NVDA, { dec: 18, usd: 180, vol: 90_000 }]]);
  assert.deepEqual(sides(TOKEN, GME, b), { token: TOKEN, quote: GME, tokenIs0: true });
  assert.deepEqual(sides(GME, TOKEN, b), { token: TOKEN, quote: GME, tokenIs0: false });
  assert.deepEqual(sides(GME, NVDA, b), { token: GME, quote: NVDA, tokenIs0: true }); // both bridges: more volume quotes
  assert.equal(sides(TOKEN, GME), null);
  assert.deepEqual(sides(TOKEN, WETH, b), { token: TOKEN, quote: WETH, tokenIs0: true }); // quote assets come first
  // v2 sell of 1,000 TOKEN for 2 GME (pool-side amounts): 0.002 GME a token, $0.05; $50 moved
  const p = priceSwap({ venue: "v2", pool: POOL, a0: (10n ** 21n).toString(), a1: (-2n * 10n ** 18n).toString(), sqrt: "0", token0: TOKEN, token1: GME }, 18, 3000, b)!;
  assert.equal(p.quote, GME); assert.ok(Math.abs(p.price - 0.002) < 1e-12); assert.ok(Math.abs(p.priceUsd - 0.05) < 1e-12); assert.ok(Math.abs(p.usd - 50) < 1e-9);
});

test("a swap under $0.01 sets no price; at $0.01 it does", () => {
  // MHD 2026-11-02: 7e-8 WETH for 1.4e-11 tokens, $0.00016, "priced" at $11.19M a token
  assert.equal(priceSwap({ venue: "v2", pool: POOL, a0: "-14285714", a1: "70000000000", sqrt: "0", token0: TOKEN, token1: WETH }, 18, 2285), null);
  close(priceSwap({ venue: "v2", pool: POOL, a0: "-1000000000000000000", a1: "10000", sqrt: "0", token0: TOKEN, token1: USDG }, 18, 3000)!.priceUsd, 0.01);
});

test("a swap that drains a v4 range to its tick limit: the price is what it paid ($1 and up), dust gets none", () => {
  // the pool ends at the max sqrtPrice (tick 887,272): its price would be ~3.4e38 raw
  const MAX = "1461446703485210103287273052203988822378723970341";
  const p = priceSwap({ venue: "v4", pool: POOL, a0: (4n * 10n ** 24n).toString(), a1: "-200000000", sqrt: MAX, token0: TOKEN, token1: USDG }, 18, 3000)!;
  close(p.priceUsd, 0.00005); // $200 for 4M tokens
  assert.equal(priceSwap({ venue: "v4", pool: POOL, a0: "4000", a1: "-2", sqrt: MAX, token0: TOKEN, token1: USDG }, 18, 3000), null);
});

test("Flap curve: the price is its price word over 18 quote decimals (a USDG quote has 6), the worth what the trader paid", () => {
  const sq = (post: number) => BigInt(Math.round(Math.sqrt(post / 1e18) * 2 ** 96)).toString();
  // 0x695d9e5e…: 0.0000995 ETH for 54,938.38 tokens, postPrice 1738761665
  const e = priceSwap({ venue: "curve", pool: FLAP_ID, a0: "-54938379134743491453254", a1: "99500000000000", sqrt: sq(1738761665), token0: TOKEN, token1: "0x0000000000000000000000000000000000000000" }, 18, 2000)!;
  assert.equal(e.tokenDelta, 54938379134743491453254n);
  assert.ok(Math.abs(e.price / 1.738761665e-9 - 1) < 1e-9);
  assert.ok(Math.abs(e.usd - 0.199) < 1e-9);
  // block 117964227: 0.177842 USDG for 49,255.89 tokens, postPrice 3466318044211 (execution 3.61e-6: fee and tax)
  const u = priceSwap({ venue: "curve", pool: FLAP_ID, a0: "-49255894722916041508248", a1: "177842", sqrt: sq(3466318044211), token0: TOKEN, token1: USDG }, 18, 2000)!;
  assert.ok(Math.abs(u.price / 3.466318044211e-6 - 1) < 1e-9, String(u.price));
  assert.ok(Math.abs(u.usd - 0.177842) < 1e-9);
  // a launch buy of 0.000001 ETH ($0.002) is dust anywhere else; here the price is the curve's, not what the trade paid
  const d = priceSwap({ venue: "curve", pool: FLAP_ID, a0: "-552000000000000000000", a1: "1000000000000", sqrt: sq(1738761665), token0: TOKEN, token1: "0x0000000000000000000000000000000000000000" }, 18, 2000)!;
  assert.ok(Math.abs(d.price / 1.738761665e-9 - 1) < 1e-9);
  assert.equal(priceSwap({ venue: "curve", pool: POOL, a0: "-552000000000000000000", a1: "1000000000000", sqrt: "0", token0: TOKEN, token1: "0x0000000000000000000000000000000000000000" }, 18, 2000), null); // a Pons curve's dust
});

test("Bags curve: its price word is the raw ratio, read with the quote's own decimals (only Flap's is over 18)", () => {
  const sq = (word: number) => BigInt(Math.round(Math.sqrt(word / 1e18) * 2 ** 96)).toString();
  // 0x8581f56a…: 0.015 ETH for 11,779,465 tokens, price word 1262178458
  const e = priceSwap({ venue: "curve", pool: POOL, a0: "-11779465442676648427158855", a1: "15000000000000000", sqrt: sq(1262178458), token0: TOKEN, token1: "0x0000000000000000000000000000000000000000" }, 18, 2000)!;
  assert.ok(Math.abs(e.price / 1.262178458e-9 - 1) < 1e-9);
  assert.ok(Math.abs(e.usd - 30) < 1e-9);
  // the same word against a 6-decimal quote: 1e12 times the price a Flap id would give
  const u = priceSwap({ venue: "curve", pool: POOL, a0: "-1000000000000000000000", a1: "1262", sqrt: sq(1262178458), token0: TOKEN, token1: USDG }, 18, 2000)!;
  assert.ok(Math.abs(u.price / 1.262178458e3 - 1) < 1e-9, String(u.price));
});

test("Clink curve: its id tells it from Flap's, so its price is read with the quote's own decimals", () => {
  // 1,000 USDG (6 decimals) for 25M tokens at 0.00004 USDG each, raw 4e-17
  const u = priceSwap({ venue: "curve", pool: clinkCurveId(TOKEN), a0: "-25000000000000000000000000", a1: "1000000000", sqrt: BigInt(Math.round(Math.sqrt(4e-17) * 2 ** 96)).toString(), token0: TOKEN, token1: USDG }, 18, 2000)!;
  assert.ok(Math.abs(u.priceUsd / 4e-5 - 1) < 1e-6, String(u.priceUsd)); assert.equal(u.usd, 1000);
});

test("mainPools: a side pool never prices a bridge; a new busy pool does at once; a pool quiet for a day is out", () => {
  const at = 10_000_000, pick = (o: object) => [...mainPools(new Map(Object.entries(o)), at).keys()];
  assert.deepEqual(pick({ real: { n: 40, usd: 107, block: at - 20_000 }, side: { n: 1, usd: 262, block: at } }), ["real"]); // SBUX, 2026-12-12
  assert.deepEqual(pick({ curve: { n: 40, usd: 1, block: at - 400_000 }, graduated: { n: 5, usd: 3, block: at } }), ["curve", "graduated"]);
  assert.deepEqual(pick({ old: { n: 900, usd: 1, block: at - 900_000 }, now: { n: 1, usd: 3, block: at } }), ["now"]);
  assert.deepEqual(pick({}), []);
});

test("unpaid: a pool that only emits Swap logs is out, whoever vouches for it; a real fork and a verified Flap curve stay", () => {
  const OTHER = "0x" + "33".repeat(20);
  const sw = (pool: string, o: object = {}) => ({ venue: "v2" as const, pool, a0: "-5000", a1: "1000", sqrt: "0", token0: TOKEN, token1: WETH, tx_hash: "0xt", verified: 0, factory: "0xf", ...o });
  const tr = (token: string, f: string, t: string, amt: string) => ({ tx_hash: "0xt", token, f, t, amt });
  const fake = sw("0xfake"), vouched = sw("0xvouched", { verified: 1 }), dust = sw("0xdust"), fork = sw("0xfork"), netted = sw("0xnet");
  const flap = sw("0xflap", { factory: FLAP_CURVE_BEACON, verified: 1 }), copy = sw("0xcopy", { factory: FLAP_CURVE_BEACON }), v4 = sw("0xv4", { venue: "v4" });
  const pair = sw("0xpair", { token1: OTHER }), half = sw("0xhalf", { token1: OTHER });
  const out = unpaid([fake, vouched, dust, fork, netted, flap, copy, v4, pair, half], [
    tr(TOKEN, "0xvouched", "0xw", "5000"), // the token moved, its price didn't: still nothing paid
    tr(WETH, "0xw", "0xdust", "1"), tr(WETH, "0xw", "0xfork", "1000"), tr(WETH, "0xw", "0xnet", "600"),
    tr(TOKEN, "0xpair", "0xw", "5000"), tr(OTHER, "0xw", "0xpair", "1000"), tr(TOKEN, "0xhalf", "0xw", "5000"),
    { ...tr(WETH, "0xw", "0xfake", "1000"), tx_hash: "0xother" }, // another tx's payment doesn't count
  ]);
  assert.deepEqual([...out], [fake, vouched, dust, copy, half]);
  // two swaps in one tx claim twice what moved once
  assert.equal(unpaid([sw("0xa"), sw("0xa"), sw("0xa")], [tr(WETH, "0xw", "0xa", "1000")]).size, 3);
});

test("unpaid, a maker: its vault took one side and gave the other; a log that repeats another pool's swap is out", () => {
  const ID = makerPoolId("0x" + "44".repeat(20), TOKEN, USDG), B = "0x" + "55".repeat(20), IDB = makerPoolId("0x" + "44".repeat(20), B, USDG);
  const sw = (o: object = {}) => ({ venue: "omm" as "omm" | "v3", pool: ID, a0: "-5000", a1: "1000", sqrt: "0", token0: TOKEN, token1: USDG, tx_hash: "0xt", verified: 0, factory: "", ...o });
  const tr = (token: string, f: string, t: string, amt: string) => ({ tx_hash: "0xt", token, f, t, amt });
  const routed = (venue: string) => [tr(USDG, "0xtrader", "0xrouter", "1000"), tr(USDG, "0xrouter", venue, "1000"), tr(TOKEN, venue, "0xrouter", "5000"), tr(TOKEN, "0xrouter", "0xtrader", "5000")];
  assert.equal(unpaid([sw()], routed("0xvault")).size, 0);
  assert.equal(unpaid([sw()], []).size, 1); // nothing moved
  const v3 = sw({ venue: "v3", pool: "0xv3" }), copy = sw();
  assert.deepEqual([...unpaid([v3, copy], routed("0xv3"))], [copy]); // the v3 pool's own swap, told twice
  // one vault buys a coin and sells another in one tx: its USDG nets to nothing, each coin moved as the log says
  const two = [sw(), sw({ pool: IDB, token0: B, a0: "700", a1: "-1000" })];
  assert.equal(unpaid(two, [...routed("0xvault"), tr(B, "0xtrader", "0xvault", "700"), tr(USDG, "0xvault", "0xtrader", "1000")]).size, 0);
});
