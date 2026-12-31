import { test } from "node:test";
import assert from "node:assert/strict";
import { band, canFillSwaps, clinkPrice, clip, lastOf, memoMs, noLiquidity, poolState, sameLayout, topTen } from "./cards.ts";

const near = (a: number | null | undefined, b: number, tol = 1e-9) => assert.ok(a != null && Math.abs(a - b) <= Math.abs(b) * tol, `${a} ≠ ${b}`);
const X96 = 2n ** 96n;

test("poolState: price and liquidity from v2 reserves and v3/v4 band amounts, either token order", () => {
  // 1M TOKEN against 100 WETH: 1e-4 WETH per token, $2,000 ETH → $400,000 (both sides)
  const v2 = poolState("v2", true, 18, 18, 2000, { r0: 10n ** 24n, r1: 10n ** 20n })!;
  near(v2.price, 1e-4); near(v2.liquidityUsd, 400_000); near(v2.quoteUsd, 200_000); assert.equal(v2.kind, "reserves");
  // v3, token is token0 at P = 1e-4 (√P = 0.01): the band holds 1M TOKEN + 100 WETH; the pool's balances twice that
  const a = poolState("v3", true, 18, 18, 2000, { sqrt: X96 / 100n, L: 10n ** 22n, b0: 2n * 10n ** 24n, b1: 2n * 10n ** 20n, band: [1e24, 1e20] })!;
  near(a.price, 1e-4); near(a.liquidityUsd, 400_000); assert.equal(a.kind, "active"); near(a.balancesUsd, 800_000);
  // v4, token is token1: P = 1e4 token per WETH; the band holds 100 WETH (token0) + 1M TOKEN (token1)
  const b = poolState("v4", false, 18, 18, 2000, { sqrt: X96 * 100n, L: 10n ** 22n, band: [1e20, 1e24] })!;
  near(b.price, 1e-4); near(b.liquidityUsd, 400_000); near(b.quoteUsd, 200_000); assert.equal(b.balancesUsd, null);
  // one-sided (all token, no WETH in the band): the total is the token side, a sell meets nothing
  const o = poolState("v3", true, 18, 18, 2000, { sqrt: X96 / 100n, L: 1n, band: [1e24, 0] })!;
  near(o.liquidityUsd, 200_000); assert.equal(o.quoteUsd, 0);
  // no band (a failed tick read): liquidity unknown, never the virtual reserves
  assert.equal(poolState("v4", false, 18, 18, 2000, { sqrt: X96 * 100n, L: 10n ** 22n })!.liquidityUsd, null);
  // unknown token decimals: no price; v2 depth is still known (it only needs the quote side)
  const c = poolState("v2", true, null, 6, 1, { r0: 10n ** 24n, r1: 5n * 10n ** 9n })!;
  assert.equal(c.price, null); near(c.liquidityUsd, 10_000);
  assert.equal(poolState("v3", true, 18, 18, 2000, {}), null);
});

test("band: a full-range position gives its reserves, a one-tick position its real size", () => {
  // tick 0 (P = 1), L = 1e20: full range (spacing 60) holds L/√P token0 and L·√P token1
  const L = 10n ** 20n, full = new Map([[-887220, L], [887220, -L]]);
  const [f0, f1] = band(X96, 0, L, full, -887272, 887272);
  near(f0, 1e20, 1e-6); near(f1, 1e20, 1e-6);
  // the same L between ticks -3 and 3 holds L·(1 - 1.0001^-1.5) of each, about 1.5e16, not 1e20
  const [n0, n1] = band(X96, 0, L, new Map([[-3, L], [3, -L]]), -92103, 92103);
  near(n0, 1e20 * (1 - 1.0001 ** -1.5)); near(n1, 1e20 * (1 - 1.0001 ** -1.5));
  // a second position above the price adds only token0 (it is out of range below it)
  const [u0, u1] = band(X96, 0, L, new Map([[-3, L], [3, -L], [600, L], [660, -L]]), -92103, 92103);
  near(u0, n0 + 1e20 * (1.0001 ** -300 - 1.0001 ** -330)); near(u1, n1);
});

test("poolState curve: price is the last trade, liquidity the quote the curve really holds", () => {
  const m = poolState("curve", true, 18, 18, 3000, { q: 2n * 10n ** 18n, last: 1e-6 })!;
  assert.deepEqual([m.price, m.liquidityUsd, m.quoteUsd, m.kind], [1e-6, 6000, 6000, "curve"]);
  assert.equal(poolState("curve", true, 18, 18, 3000, {}), null, "no balance read");
});

test("poolState: a Metric OMM pool's price is its last trade, its liquidity both balances", () => {
  // token is token0: 1M TOKEN and 50,000 USDG held, last trade 0.04 USDG a token → $40,000 + $50,000
  const m = poolState("omm", true, 18, 6, 1, { b0: 10n ** 24n, b1: 5n * 10n ** 10n, last: 0.04 })!;
  assert.equal(m.price, 0.04); near(m.liquidityUsd, 90_000); near(m.quoteUsd, 50_000); assert.equal(m.kind, "balances");
  assert.equal(poolState("omm", true, 18, 6, 1, { b0: 10n ** 24n, b1: 5n * 10n ** 10n })!.liquidityUsd, null); // no trade yet
});

test("topTen: each token's 10 largest holders that aren't skipped", () => {
  const cs = [
    ...Array.from({ length: 12 }, (_, i) => ({ token: "a", holder: `h${i}`, amt: String(100 - i) })),
    { token: "b", holder: "pool", amt: "1000" }, { token: "b", holder: "w", amt: "5" },
  ];
  // a: h1 skipped, so h0 + h2..h10 (100 + 98 + ... + 90); b: the pool skipped
  assert.deepEqual(topTen(cs, (h) => h === "h1" || h === "pool"), [{ token: "a", top: String(100 + 98 + 97 + 96 + 95 + 94 + 93 + 92 + 91 + 90) }, { token: "b", top: "5" }]);
  assert.deepEqual(topTen([{ token: "c", holder: "pool", amt: "7" }], () => true), []);
});

test("memoMs: a card without a priced main pool is kept 3 s, a priced one 60 s", () => {
  assert.equal(memoMs(null), 3_000);
  assert.equal(memoMs({ main_pool: null }), 3_000);
  assert.equal(memoMs({ main_pool: { price_usd: null } }), 3_000);
  assert.equal(memoMs({ main_pool: { price_usd: 0.0012 } }), 60_000);
});

test("not a market price: no liquidity at the price, or a hook that may fill the swap itself", () => {
  assert.ok(noLiquidity("v4", { L: 0n }) && noLiquidity("v2", { r0: 5n, r1: 0n }));
  assert.ok(!noLiquidity("v3", { L: 1n }) && !noLiquidity("v2", { r0: 5n, r1: 5n }) && !noLiquidity("curve", {}), "unread or real: no finding");
  assert.ok(canFillSwaps("0x4ec8dc13e5e8a6dc90d55e8d438f28ff6dfe8088"), "bit 3, beforeSwapReturnsDelta");
  assert.ok(!canFillSwaps("0xe5e702641ea86f4ae6cc3cdaed2b886f976be044"), "the Pons hook only takes a cut (bit 2)");
  assert.ok(!canFillSwaps("") && !canFillSwaps(undefined) && !canFillSwaps("0x0000000000000000000000000000000000000000"));
});

test("a pool paired with a coin without a bridge price is worth at most what that coin's own pools can pay out", () => {
  const m = { price: 1, liquidityUsd: 200, quoteUsd: 100, kind: "reserves" as const, balancesUsd: null };
  assert.equal(clip(m, 100), m);
  assert.deepEqual([clip(m, 10).quoteUsd, clip(m, 10).liquidityUsd], [10, 20]);
  assert.deepEqual(lastOf([{ q: 5, usd: 9 }, { q: 5_000, usd: 2 }], 18), { usd: 2, dec: 18, cap: 5_005 });
  assert.deepEqual(lastOf([{ q: 0, usd: null }], 18), { usd: 0, dec: 18, cap: 0 }, "nothing left: worth nothing");
  assert.equal(lastOf([{ q: 0, usd: null }, { q: null, usd: null }], 18), null, "a pool that could not be read is not a dead one");
  assert.equal(lastOf([], 18), null);
});

test("a position moved since the ticks were read is noticed, and never counts below zero", () => {
  const net = new Map([[-10, 5n], [10, -5n], [-100, 7n], [100, -7n]]), c = { tick: 0, L: 12n, net };
  assert.ok(sameLayout(c, 0, 12n) && sameLayout(c, 50, 7n) && sameLayout(c, -50, 7n) && sameLayout(c, 10, 7n) && sameLayout(c, -10, 12n) && sameLayout(c, 150, 0n));
  assert.ok(!sameLayout(c, 0, 7n) && !sameLayout(c, 50, 12n));
  const [a0, a1] = band(2n ** 96n, 0, 10n ** 6n, new Map([[-10, 10n ** 9n], [10, -(10n ** 9n)]]), -1000, 1000); // 1e9 left since
  assert.ok(a0 > 0 && a1 > 0);
});

test("Clink curve: priced by its own state, before any trade too; listed, by its last trade", () => {
  const st = (phase: bigint, reserve: bigint, sold: bigint) => [0n, phase, 0n, 0n, reserve, 0n, 4n * 10n ** 18n, 1_333_333_333_333_333_334n, sold]; // curveOf: 4 ETH to raise
  near(clinkPrice(st(1n, 0n, 0n)), 1.25e-9); near(clinkPrice(st(2n, 4n * 10n ** 18n, 8n * 10n ** 26n)), 2e-8); // sixteen times the start
  assert.equal(clinkPrice(st(3n, 0n, 8n * 10n ** 26n)), null);
  const c = poolState("curve", true, 18, 18, 2000, { q: 0n, own: 1.25e-9, last: null })!;
  near(c.price, 1.25e-9); assert.equal(c.quoteUsd, 0);
  near(poolState("curve", true, 18, 6, 1, { q: 10n ** 9n, own: 4e-17, last: 9 })!.price, 4e-5); // a 6-decimal quote
  assert.equal(poolState("curve", true, 18, 18, 2000, { q: 1n, own: null, last: 7 })!.price, 7);
  assert.equal(poolState("curve", false, 18, 18, 2000, { q: 1n, own: 4e-17, last: null })!.price, null); // seen from its quote's side
});
