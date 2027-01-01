import { test } from "node:test";
import assert from "node:assert/strict";
import { afterFees, boughtFor, fillValue, hookTook, makerLegs, short, throughLegs, tradesOfTx, withMakers, operated } from "./trades.ts";
import { bothLegs, unpricedLegs } from "./prices.ts";
import { USDG, WETH } from "../chain/constants.ts";

const A = "0x00000000000000000000000000000000000000a1", B = "0x00000000000000000000000000000000000000b2";
const ROUTER = "0x00000000000000000000000000000000000000ee", POOL = "0x00000000000000000000000000000000000000ff";
const TOKEN = "0x1111111111111111111111111111111111111111";
const tr = (log_index: number, token: string, from: string, to: string, amount: bigint) => ({ log_index, token, from, to, amount: amount.toString() });
const px = (log_index: number, token_delta: bigint, usd: number, quote = WETH, quote_amount = 0.01) => ({ log_index, token: TOKEN, quote, token_delta: token_delta.toString(), usd, quote_amount });

test("a router buy is the signer's buy, valued by the swap", () => {
  const t = tradesOfTx(A, [tr(1, WETH, A, ROUTER, 10n), tr(2, WETH, ROUTER, POOL, 10n), tr(3, TOKEN, POOL, ROUTER, 500n), tr(5, TOKEN, ROUTER, A, 500n)], [px(4, 500n, 23)], []);
  assert.deepEqual(t, [{ wallet: A, token: TOKEN, amount: 500n, usd: 23, eth: 0.01, via: "swap" }]);
});

test("a sell: the wallet's balance went down; a USDG-quoted swap has no ETH part", () => {
  const t = tradesOfTx(A, [tr(1, TOKEN, A, POOL, 300n), tr(2, USDG, POOL, A, 7n)], [px(3, -300n, 7, USDG, 7)], []);
  assert.deepEqual(t, [{ wallet: A, token: TOKEN, amount: -300n, usd: 7, eth: 0, via: "swap" }]);
});

test("a solver moving tokens for someone else is not the solver's trade", () => {
  assert.deepEqual(tradesOfTx(A, [tr(1, TOKEN, POOL, ROUTER, 500n), tr(3, TOKEN, ROUTER, B, 500n)], [px(2, 500n, 23)], []), []);
});

test("an ERC-4337 bundle: each userOp's sender owns the logs before its UserOperationEvent", () => {
  const bundler = "0x00000000000000000000000000000000000000cc";
  const t = tradesOfTx(bundler,
    [tr(1, TOKEN, POOL, A, 100n), tr(4, TOKEN, B, POOL, 40n)],
    [px(2, 100n, 5), px(5, -40n, 2)],
    [{ log_index: 3, sender: A }, { log_index: 6, sender: B }]);
  assert.deepEqual(t, [
    { wallet: A, token: TOKEN, amount: 100n, usd: 5, eth: 0.01, via: "userop" },
    { wallet: B, token: TOKEN, amount: -40n, usd: 2, eth: 0.01, via: "userop" },
  ]);
});

test("a sender with two userOps in one bundle: one trade per token, netted over both", () => {
  const t = tradesOfTx(ROUTER, [tr(1, TOKEN, A, POOL, 40n), tr(4, TOKEN, B, POOL, 7n), tr(7, TOKEN, A, POOL, 41n)],
    [px(2, -40n, 2), px(5, -7n, 1), px(8, -41n, 3)], [{ log_index: 3, sender: A }, { log_index: 6, sender: B }, { log_index: 9, sender: A }]);
  assert.deepEqual(t, [
    { wallet: A, token: TOKEN, amount: -81n, usd: 5, eth: 0.02, via: "userop" },
    { wallet: B, token: TOKEN, amount: -7n, usd: 1, eth: 0.01, via: "userop" },
  ]);
});

test("a swap without a price still makes the trade, worth unknown", () => {
  const OTHER = "0x2222222222222222222222222222222222222222";
  const legs = unpricedLegs({ venue: "v2", pool: POOL, a0: "-500", a1: "40", sqrt: "0", token0: TOKEN, token1: OTHER, log_index: 3 });
  assert.deepEqual(legs.map((l) => [l.token, l.token_delta, l.usd]), [[TOKEN, "500", null], [OTHER, "-40", null]]);
  const t = tradesOfTx(A, [tr(1, OTHER, A, POOL, 40n), tr(2, TOKEN, POOL, A, 500n)], legs, []);
  assert.deepEqual(t, [
    { wallet: A, token: TOKEN, amount: 500n, usd: null, eth: null, via: "swap" },
    { wallet: A, token: OTHER, amount: -40n, usd: null, eth: null, via: "swap" },
  ]);
  // a WETH/USDG-style pool of two quote assets has no token legs
  assert.deepEqual(unpricedLegs({ venue: "v2", pool: POOL, a0: "1", a1: "-1", sqrt: "0", token0: WETH, token1: USDG, log_index: 1 }), []);
});

test("a Relay fill paid in neither USDG nor WETH costs what the tx's swaps of the token did, or has no price", () => {
  const T = "0x" + "aa".repeat(20), f = { token: T, amount: "50", usdg_in: "0", weth_in: "0" };
  const leg = (token_delta: string, usd: number | null, quote = WETH) => ({ log_index: 1, token: T, quote, token_delta, usd, quote_amount: 0.01 });
  assert.deepEqual(fillValue({ ...f, usdg_in: "7000000" }, 3000, [leg("100", 40)]), { usd: 7, eth: 0, priced: 1 }); // what was paid comes first
  assert.deepEqual(fillValue(f, 3000, [leg("100", 40), leg("-100", 90)]), { usd: 20, eth: 0.005, priced: 1 });       // half of what the swap bought; the sale is not a cost
  assert.deepEqual(fillValue(f, 3000, [leg("100", null)]), { usd: 0, eth: 0, priced: 0 });
  assert.deepEqual(fillValue(f, 3000, []), { usd: 0, eth: 0, priced: 0 });
});

test("a swap of two coins is a trade of both for a wallet that gave one and took the other", () => {
  const MU = "0x2222222222222222222222222222222222222222";
  const legs = bothLegs({ ...px(3, 500n, 20, MU, 4), quote_delta: "-40" });
  const t = tradesOfTx(A, [tr(1, MU, A, POOL, 40n), tr(2, TOKEN, POOL, A, 500n)], legs, []);
  assert.deepEqual(t, [
    { wallet: A, token: TOKEN, amount: 500n, usd: 20, eth: 0, via: "swap" },
    { wallet: A, token: MU, amount: -40n, usd: 20, eth: 0, via: "swap" },
  ]);
  assert.equal(bothLegs({ ...px(3, 500n, 20), quote_delta: "-40" }).length, 1); // against WETH: one coin
});

// 0x5f11ce116a… (2026-12-13): three venues took the coins, one of them a market maker whose log names no amounts
test("a market maker's part of a split sale is valued by what it paid; routers, actors and decoded venues are not makers", () => {
  const MAKER = "0x00000000000000000000000000000000000000dd", FEE = "0x00000000000000000000000000000000000000fe";
  const xs = [tr(1, TOKEN, A, ROUTER, 900n), tr(2, TOKEN, ROUTER, POOL, 580n), tr(3, USDG, POOL, ROUTER, 26_034_000_000n),
    tr(5, TOKEN, ROUTER, MAKER, 320n), tr(6, USDG, MAKER, ROUTER, 14_499_000_000n), tr(7, USDG, ROUTER, FEE, 1_000_000n), tr(8, USDG, ROUTER, A, 40_532_000_000n)];
  const legs = [px(4, -580n, 26_034, USDG, 26_034)], before = tradesOfTx(A, xs, legs, []);
  const makers = makerLegs(xs, new Set([A, POOL]), 3000);
  assert.deepEqual(makers, [{ log_index: 6 - 1, token: TOKEN, quote: USDG, token_delta: "-320", usd: 14_499, quote_amount: 14_499 }]);
  assert.equal(short(before, legs).length, 1);
  assert.equal(tradesOfTx(A, xs, withMakers(before, legs, makers), [])[0].usd, 40_533);
  // one that was paid in USDG and WETH for its coins (0x17c57119…): a fill each, the coins shared out by worth
  const both = makerLegs([tr(1, TOKEN, MAKER, A, 400n), tr(2, USDG, A, MAKER, 9_000_000n), tr(3, WETH, A, MAKER, 10n ** 15n)], new Set([A]), 3000);
  assert.deepEqual(both, [{ log_index: 1, token: TOKEN, quote: USDG, token_delta: "300", usd: 9, quote_amount: 9 }, { log_index: 1, token: TOKEN, quote: WETH, token_delta: "100", usd: 3, quote_amount: 0.001 }]);
  assert.deepEqual(makerLegs([tr(1, TOKEN, MAKER, A, 400n), tr(2, USDG, MAKER, A, 9_000_000n), tr(3, WETH, A, MAKER, 10n ** 15n)], new Set([A]), 3000), []); // gave one, took the other
  // the swaps cover the sale already: a maker's leg is never added on top
  const full = [px(4, -900n, 40_000, USDG, 40_000)];
  assert.deepEqual(withMakers(tradesOfTx(A, xs, full, []), full, makers), full);
});

// 0x66ae9c81e2… (2026-12-03): part of the coins went to a maker for another coin, which a pool then bought for USDG
test("a part of a sale that goes through another coin is worth what that coin made; one that stays with someone is worth nothing known", () => {
  const MAKER = "0x00000000000000000000000000000000000000dd", MID = "0x00000000000000000000000000000000000000cc", POOL2 = "0x00000000000000000000000000000000000000bb";
  const xs = [tr(1, TOKEN, A, ROUTER, 1000n), tr(2, TOKEN, ROUTER, POOL, 400n), tr(3, USDG, POOL, ROUTER, 10_145_000_000n), tr(5, TOKEN, ROUTER, MAKER, 600n), tr(6, MID, MAKER, ROUTER, 2_356n),
    tr(7, MID, ROUTER, POOL2, 2_356n), tr(8, USDG, POOL2, ROUTER, 15_174_000_000n)];
  const legs = [px(4, -400n, 10_145, USDG, 10_145), { ...px(9, -2_356n, 15_174, USDG, 15_174), token: MID }], before = tradesOfTx(A, xs, legs, []);
  const priced = (ls: typeof legs) => throughLegs([...ls, ...makerLegs(xs, new Set([A, POOL, POOL2]), 3000)]).slice(ls.length).filter((l) => l.usd !== null);
  assert.equal(before[0].usd, 10_145);
  assert.equal(tradesOfTx(A, xs, withMakers(before, legs, priced(legs)), [])[0].usd, 25_319);
  // only half of the other coin was sold, or its sale has no price: no worth is guessed
  assert.deepEqual(priced([legs[0], { ...legs[1], token_delta: "-1178" }]), []);
  assert.deepEqual(priced([legs[0], { ...legs[1], usd: null as never }]), []);
  // a swap log of two coins without a price (0xbc348bd5f0…), and the same for a purchase
  const two = (d: bigint) => [{ ...px(5, d * 600n, 0), quote: MID, usd: null }, { ...px(5, -d * 2_356n, 0), token: MID, quote: TOKEN, usd: null }, { ...px(9, d * 2_310n, 15_174), token: MID }];
  for (const d of [-1n, 1n]) assert.equal(throughLegs(two(d))[0].usd, 15_174);
  // the other coin's market price says something else: what it made counts; and through two coins in a row
  assert.equal(throughLegs(two(-1n).map((l) => (l.log_index === 5 ? { ...l, usd: 99_999 } : l)))[0].usd, 15_174);
  const END = "0x00000000000000000000000000000000000000ee", hop = [...two(-1n).slice(0, 2), { ...px(7, -2_356n, 0), token: MID, quote: END, usd: null }, { ...px(7, 50n, 0), token: END, quote: MID, usd: null }, { ...px(9, -50n, 800), token: END }];
  assert.equal(throughLegs(hop)[0].usd, 800);
});

// 0xbfe99f385d… (2026-12-31): hook pools handed the coins on to another pool, and both logged them: $3,375 kept, $1,675 paid
test("a sale whose pools hand the same coins on is worth them once; coins sold straight out of a pool position keep their full worth", () => {
  const legs = [px(4, -1000n, 800), px(6, -1000n, 820)];
  assert.equal(tradesOfTx(A, [tr(1, TOKEN, A, POOL, 1000n), tr(5, TOKEN, POOL, ROUTER, 1000n)], legs, [])[0].usd, 810);
  assert.equal(tradesOfTx(A, [tr(1, TOKEN, A, POOL, 5n), tr(5, TOKEN, ROUTER, POOL, 2000n)], legs, [])[0].usd, 1620);
  assert.equal(tradesOfTx(A, [tr(1, TOKEN, POOL, A, 1000n)], [px(4, 1500n, 900)], [])[0].usd, 900); // a purchase that lost a tax
});

test("a wallet that an app operates: the tx is sent to it by another account, and the sale is the wallet's", async () => {
  const xs = [tr(1, TOKEN, A, POOL, 300n), tr(2, USDG, POOL, A, 7n)], legs = [px(3, -300n, 7, USDG, 7)], relayer = ROUTER;
  assert.deepEqual(tradesOfTx(relayer, xs, legs, []), []); // all we saw of it until 2027-01-01
  const [t, ...more] = tradesOfTx(relayer, xs, legs, [], A);
  assert.deepEqual([t.wallet, t.amount, t.usd, t.via, more.length], [A, -300n, 7, "userop", 0]);
  let asked = 0;
  const code = async (a: string) => { asked++; return a === A ? "0xef0100" + "11".repeat(20) : "0x6080"; };
  assert.deepEqual([...await operated([A, POOL, A], code)], [A]); // a bot's contract is no wallet
  await operated([A, POOL], code); assert.equal(asked, 2); // known from then on
});

test("a coin that only passed through the wallet: what is left of it has its own worth, not the whole route's", () => {
  const MU = "0x2222222222222222222222222222222222222222", mu = (at: number, d: bigint, usd: number) => ({ ...px(at, d, usd, USDG, usd), token: MU });
  const xs = [tr(1, USDG, A, POOL, 1000n), tr(2, MU, POOL, A, 10_000n), tr(4, MU, A, ROUTER, 9_999n), tr(5, TOKEN, ROUTER, A, 500n)];
  const legs = [mu(3, 10_000n, 1000), mu(6, -9_999n, 999.9), px(6, 500n, 999.9, USDG, 999.9)];
  const t = tradesOfTx(A, xs, legs, []);
  assert.deepEqual(t.map((x) => [x.token, x.amount, Math.round(x.usd! * 10) / 10]), [[MU, 1n, 0.1], [TOKEN, 500n, 999.9]]);
  // most of it came and went at a twentieth of the price: what stayed is what the dear swap bought
  assert.equal(tradesOfTx(A, [tr(1, TOKEN, POOL, A, 2000n), tr(3, TOKEN, A, POOL, 1900n)], [px(2, 100n, 960), px(2, 1900n, 1), px(4, -1900n, 1)], [])[0].usd, 960);
  // the pool's hook took 2% of the coin and sold it itself: the wallet paid the full price; its own route selling 2% is another matter
  const fee = (who: string) => tradesOfTx(A, [tr(1, TOKEN, POOL, A, 98n)], [{ ...px(2, 100n, 50), sender: ROUTER }, { ...px(4, -2n, 1), sender: who }], [])[0].usd;
  assert.deepEqual([fee(POOL), fee(ROUTER)], [50, 49]);
  assert.equal(tradesOfTx(A, [tr(1, TOKEN, POOL, A, 2n)], [{ ...px(2, 100n, 50), sender: ROUTER }, { ...px(4, -98n, 49), sender: POOL }], [])[0].usd, 1);
  // one way only, a transfer tax took part of it: the whole price was paid for what arrived
  assert.equal(tradesOfTx(A, [tr(1, TOKEN, POOL, A, 90n)], [px(2, 100n, 50)], [])[0].usd, 50);
});

test("the same coins through a second pool of the pool's own, and a burn next to a mint, add nothing to the worth", () => {
  const own = { ...px(3, -100n, 50) }, second = { ...px(5, -100n, 52), second: true as const }, sale = [tr(1, TOKEN, A, POOL, 100n)];
  assert.equal(tradesOfTx(A, sale, [own, second], [])[0].usd, 50);
  assert.equal(tradesOfTx(A, sale, [second], [])[0].usd, 52); // no swap of its own: the two-coin one tells
  assert.equal(tradesOfTx(A, sale, [{ ...px(3, -40n, 20) }, { ...px(5, -60n, 31), second: true as const }], [])[0].usd, 51); // a part each
  const Z = "0x0000000000000000000000000000000000000000";
  assert.deepEqual(makerLegs([tr(1, TOKEN, A, Z, 10n), tr(2, USDG, Z, A, 9_000_000n)], new Set([A]), 2000), []);
  // the pool's log says ten times what moved
  assert.equal(tradesOfTx(A, [tr(1, TOKEN, POOL, A, 10n)], [px(2, 100n, 3740)], [])[0].usd, 374);
});

test("a hook's fee on the money side: a sale is worth what is left of it, a purchase costs it too; only the listed hooks, never a fee in the coin", () => {
  const w = (...xs: bigint[]) => `0x${xs.map((x) => x.toString(16).padStart(64, "0")).join("")}`, ID = `0x${"7d".repeat(32)}`, ETH = "0x0000000000000000000000000000000000000000";
  const PONS = "0xe5e702641ea86f4ae6cc3cdaed2b886f976be044", NO_ID = "0xb17f8f2028325be1ec3e2157e215c4107eae9fec", FLAG = "0x0af57f62982d03066ef917acad87f771c06528ec";
  const leg = (at: number, token: bigint, eth: bigint, usd: number, pool = ID) => ({ ...px(at, token, usd), quote: ETH, pool, quote_delta: eth.toString(), quote_amount: Math.abs(Number(eth)) / 1e18 });
  const fee = (at: number, address: string, data: string, topic1 = ID) => ({ log_index: at, address, topic1, data }), usd = (x: { usd: number | null }[]) => x.map((l) => +l.usd!.toFixed(6));
  // 0xfa0343db…: 0.00426447 ETH in the pool's log, 1% kept, 0.00422182 paid
  const sale = leg(12, -203865n, 4_264_470_000_000_000n, 100);
  const [net] = afterFees([sale], [fee(13, PONS, w(0n, 42_644_700_000_000n, 0n))]);
  assert.deepEqual([+net.usd!.toFixed(6), +net.quote_amount.toFixed(8)], [99, 0.00422183]);
  assert.deepEqual(usd(afterFees([leg(12, 500n, -970n, 97)], [fee(11, PONS, w(0n, 10n, 20n))])), [100]); // a purchase, the fee logged first
  assert.deepEqual(usd(afterFees([sale], [fee(13, PONS, w(BigInt(TOKEN), 99n, 0n))])), [100]); // kept in the coin
  assert.deepEqual(usd(afterFees([sale], [fee(13, POOL, w(0n, 42_644_700_000_000n, 0n))])), [100]); // a hook nobody checked
  assert.deepEqual(usd(afterFees([sale], [fee(13, PONS, w(0n, 42_644_700_000_000n, 0n), `0x${"00".repeat(32)}`)])), [100]); // another pool's
  assert.deepEqual(usd(afterFees([leg(1, -5n, 1000n, 100), leg(3, -5n, 1000n, 100)], [fee(2, PONS, w(0n, 10n, 0n)), fee(4, PONS, w(0n, 30n, 0n))])), [99, 97]); // each its own
  assert.deepEqual(usd(afterFees([leg(0, -5n, 9048n, 90.48)], [fee(9, NO_ID, w(0n, 530n), "")])), [85.18]);
  assert.deepEqual(usd(afterFees([leg(9, -5n, 7046n, 70.46)], [fee(13, FLAG, w(0n, 7046n, 106n, 42n, 28n, 0n))])), [68.7]);
});

test("hookTook: what the pool manager gave the pool's hook is a fee; what it paid others or the hook gave back is not", () => {
  const P = `0x${"ab".repeat(32)}`, Q = `0x${"cd".repeat(32)}`, H = "0x3333333333333333333333333333333333333333", OUT = "0x4e3468951d49f2eea976ed0d6e75ffcb44a9a544", FEES = "0x00000000000000000000000000000000000000fe";
  const leg = (log_index: number, pool = P, quote = USDG) => ({ log_index, pool, quote }), mv = (log_index: number, who: string, amount: bigint, coin = USDG) => ({ log_index, who, coin, amount });
  const hooks = new Map([[P, H], [Q, OUT]]), took = (...a: Parameters<typeof hookTook>) => [...hookTook(...a)];
  // 0x3fea2349…: $18.14 in the pool's log, 544,220 credited to the hook, $17.60 paid
  assert.deepEqual(took([leg(5)], hooks, [mv(8, H, 544_220n), mv(9, ROUTER, 17_596_479n)], []), [[0, 544_220n]]);
  // it also draws what it had saved up: the credit goes, the coin comes
  assert.deepEqual(took([leg(5)], hooks, [mv(6, H, 10n), mv(7, H, -1_000n), mv(8, H, 1_000n)], []), [[0, 10n]]);
  assert.deepEqual(took([leg(5), leg(20)], hooks, [mv(4, H, 1n), mv(21, H, 2n)], []), [[0, 1n], [1, 2n]]); // each with its swap, before or after it
  assert.deepEqual(took([leg(5)], hooks, [mv(6, H, 10n, TOKEN)], []), []); // kept in the coin
  assert.deepEqual(took([leg(5, POOL)], hooks, [mv(6, H, 10n)], []), []); // a pool without a hook
  // 0x512c6874…: paid out to another contract, and one part in and out again, before the hook's log; the trader's part comes after it
  assert.deepEqual(took([leg(10, Q)], hooks, [mv(11, FEES, 33n), mv(13, OUT, 33n), mv(15, OUT, -33n), mv(18, ROUTER, 3_291n)], [{ log_index: 17, address: OUT }]), [[0, 33n]]);
  assert.deepEqual(took([leg(10, Q)], hooks, [mv(11, ROUTER, 3_291n)], []), []); // no log: nothing known
  const sale = { log_index: 5, token: TOKEN, quote: USDG, token_delta: "-5", usd: 18.140699, quote_amount: 18.140699, pool: P, quote_delta: "18140699" };
  assert.equal(+afterFees([sale], [], new Map([[0, 544_220n]]))[0].usd!.toFixed(6), 17.596479);
  assert.equal(afterFees([sale], [], new Map([[0, 17_000_000n]]))[0].usd, 18.140699); // more than half: not a fee
});

test("boughtFor: a service's purchase is for the wallet that keeps the most of the coin, not the hook that took a fee nor one that passes it on", () => {
  const S = "0x5399d94d2cab7c252a6034042e1917a0e5e17a18", HOOK = "0x3333333333333333333333333333333333333333", MU = "0x2222222222222222222222222222222222222222";
  const xs = [tr(1, USDG, S, POOL, 21_000_000n), tr(2, TOKEN, POOL, HOOK, 1n), tr(4, TOKEN, POOL, A, 99n)], leg = [px(3, 100n, 20)], of = (x: typeof xs, l = leg) => boughtFor(x, l, S).map((t) => [t.wallet, t.token, t.amount, t.usd, t.via]);
  assert.deepEqual(of(xs), [[A, TOKEN, 99n, 21, `for:${S}`]]);
  // the hook sells its fee for another coin, in the last swap of the tx
  assert.deepEqual(of([...xs, tr(6, MU, POOL, HOOK, 5n)], [...leg, { ...px(5, 5n, 0.2), token: MU }]), [[A, TOKEN, 99n, 21, `for:${S}`]]);
  assert.deepEqual(of([...xs, tr(5, TOKEN, A, ROUTER, 99n)])[0][0], ROUTER);
  assert.deepEqual(of([tr(1, TOKEN, A, POOL, 99n), tr(2, TOKEN, POOL, A, 99n)]), []);
});
