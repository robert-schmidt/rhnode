// The swap decoder feeds stored trades and the live price. Synthetic logs with
// the exact ABI layout of each venue, including negative amounts and ticks —
// the sign-extension is the part that is easy to get silently wrong.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeSwap, SWAP_V2, SWAP_V3, SWAP_V4, SWAP_PANCAKE_V3, SWAP_MAKER, SWAP_METRIC, PONS_CURVE_BUY, PONS_CURVE_SELL, FLAP_BUY, FLAP_SELL, HOODFUN_TRADE, BAGS_BUY, BAGS_SELL, CLINK_TRADE } from "./swaplog.ts";
import { CLINK_CURVE, FLAP_PORTAL, HOODFUN_LAUNCHPAD, clinkCurveId, clinkCurveToken, flapCurveId, flapCurveToken, isMakerPool, makerPoolId } from "./constants.ts";

const w = (n: bigint) => (n < 0n ? (1n << 256n) + n : n).toString(16).padStart(64, "0");
const topicAddr = (a: string) => "0x" + a.slice(2).padStart(64, "0");
const POOL = "0x00000000000000000000000000000000000000aa";
const ROUTER = "0x00000000000000000000000000000000000000bb";
const TRADER = "0x00000000000000000000000000000000000000cc";
const SQRT = 79228162514264337593543950336n;

test("decodeSwap v3: signed amounts, price, liquidity and a negative tick", () => {
  const d = decodeSwap({ address: POOL.toUpperCase().replace("0X", "0x"), topics: [SWAP_V3, topicAddr(ROUTER), topicAddr(TRADER)], data: "0x" + w(-1500n) + w(2000n) + w(SQRT) + w(123456n) + w(-887n) });
  assert.deepEqual(d, { venue: "v3", pool: POOL, sender: ROUTER, recipient: TRADER, amount0: -1500n, amount1: 2000n, sqrtPriceX96: SQRT, liquidity: 123456n, tick: -887, fee: null });
});

test("decodeSwap v4: the poolId from topic 1, the sender from topic 2, the fee word", () => {
  const id = "0x" + "ab".repeat(32);
  const d = decodeSwap({ address: "0x000000000004444c5dc75cb358380d2e3de08a90", topics: [SWAP_V4, id, topicAddr(ROUTER)], data: "0x" + w(7n) + w(-9n) + w(SQRT) + w(1n) + w(42n) + w(3000n) });
  assert.deepEqual(d, { venue: "v4", pool: id, sender: ROUTER, recipient: null, amount0: 7n, amount1: -9n, sqrtPriceX96: SQRT, liquidity: 1n, tick: 42, fee: 3000 });
});

test("decodeSwap v2: no price, in − out per token", () => {
  const d = decodeSwap({ address: POOL, topics: [SWAP_V2, topicAddr(ROUTER), topicAddr(TRADER)], data: "0x" + w(0n) + w(500n) + w(80n) + w(0n) });
  assert.deepEqual(d, { venue: "v2", pool: POOL, sender: ROUTER, recipient: TRADER, amount0: -80n, amount1: 500n, sqrtPriceX96: null, liquidity: null, tick: null, fee: null });
});

test("decodeSwap refuses what it cannot read", () => {
  assert.equal(decodeSwap({ address: POOL, topics: ["0xdeadbeef"], data: "0x" + w(1n) }), null, "not a swap");
  assert.equal(decodeSwap({ address: POOL, topics: [SWAP_V3, topicAddr(ROUTER), topicAddr(TRADER)], data: "0x" + w(1n) + w(2n) }), null, "short data");
  assert.equal(decodeSwap({ address: POOL, topics: [SWAP_V4], data: "0x" + w(1n).repeat(6) }), null, "missing topics");
});

test("Pons v2 curve: the buy and sell of 0x08f1387c… / 0xae3a30b4… as curve-side in − out (token0 the token, token1 ETH)", () => {
  const w = (h: string) => h.replace(/^0x/, "").padStart(64, "0"), t = (a: string) => "0x" + a.padStart(64, "0");
  const buy = decodeSwap({ address: "0x0547AA29", topics: [PONS_CURVE_BUY, t("e33e9e47"), t("ff48814b")],
    data: "0x" + w("b1a2bc2ec50000") + w("1735ba04a1e116f64acb0d") + w("1c6bf526340000") + w("38d7ea4c68000") })!;
  assert.equal(buy.venue, "curve");
  assert.equal(buy.pool, "0x0547aa29");
  assert.equal(buy.amount1, 50_000_000_000_000_000n, "0.05 ETH into the curve");
  assert.equal(buy.amount0, -0x1735ba04a1e116f64acb0dn, "tokens out of the curve");
  const sell = decodeSwap({ address: "0x0547aa29", topics: [PONS_CURVE_SELL, t("811e8c8f"), t("8f84cd1b")],
    data: "0x" + w("315220e8c3f12403f770c") + w("1fb4d9f5cb59fb") + w("53adcb1c7cf8") + w("a75b9638f9f0") })!;
  assert.deepEqual([sell.amount0 > 0n, sell.amount1], [true, -0x1fb4d9f5cb59fbn]);
  assert.equal(decodeSwap({ address: "0x1", topics: [PONS_CURVE_BUY, t("1")], data: "0x" + w("1") + w("2") }), null, "a malformed one");
});

test("PancakeSwap v3: decoded as v3 from its first five words (two protocol-fee words follow)", () => {
  const t = (a: string) => "0x" + a.padStart(64, "0");
  const s = decodeSwap({ address: "0xABC", topics: [SWAP_PANCAKE_V3, t("1"), t("2")], data: "0x" + [w(-5n), w(7n), w(1n << 96n), w(10n), w(-3n), w(1n), w(2n)].join("") })!;
  assert.deepEqual([s.venue, s.pool, s.amount0, s.amount1, s.tick], ["v3", "0xabc", -5n, 7n, -3]);
});

test("decodeSwap: Metric OMM unpacks amountDeltas (amount0 high, amount1 low, pool-side), from 0x88492ce2…", () => {
  const s = decodeSwap({ address: "0x1E8FC442AD3606719F7016DED6C17B56C3CA7386", topics: [SWAP_METRIC, "0x" + "0".repeat(24) + "8f10b468b06c6fd214b65f87778827f7d113f996", "0x" + "0".repeat(24) + "8f10b468b06c6fd214b65f87778827f7d113f996"],
    data: "0x0000000000000000000000000000000001fffe8e6e7637f2d3c7c82d65820eb1000000000000000007b9242335fa7b1bffffffffffffffffffffffffb59a54f8000000000000000000001b84c968c40f00000000000000000000000000000000" })!;
  assert.equal(s.venue, "omm"); assert.equal(s.pool, "0x1e8fc442ad3606719f7016ded6c17b56c3ca7386");
  assert.equal(s.amount0, 0x07b9242335fa7b1bn); // WETH into the pool (its Transfer leg)
  assert.equal(s.amount1, -0x4a65ab08n); // USDG out of it
  assert.equal(s.sqrtPriceX96, null);
});

test("Flap portal curve: the buy of 0x695d9e5e… and the sell of 0x6a56cda6… (real logs): the pool is the token's id, amounts the trader's, the price postPrice", () => {
  const TOKEN = "0x5008d414eb3880a131e212b1092e513a1b647777", ROUTER = "0xe8852602f84e04e284286d8db01a41edd0ccefb0";
  const buy = decodeSwap({ address: FLAP_PORTAL, topics: [FLAP_BUY], data: "0x000000000000000000000000000000000000000000000000000000006b0bcc150000000000000000000000005008d414eb3880a131e212b1092e513a1b647777000000000000000000000000e8852602f84e04e284286d8db01a41edd0ccefb0000000000000000000000000000000000000000000000ba2372b0b0aa5f9214600000000000000000000000000000000000000000000000000005a7ea627b800000000000000000000000000000000000000000000000000000000e7aa9f1e000000000000000000000000000000000000000000000000000000000067a365c1" })!;
  assert.equal(buy.venue, "curve");
  assert.equal(buy.pool, flapCurveId(TOKEN));
  assert.equal(buy.pool.length, 66);
  assert.equal(flapCurveToken(buy.pool), TOKEN);
  assert.equal(buy.sender, ROUTER);
  assert.equal(buy.amount0, -54938379134743491453254n); // tokens out of the curve
  assert.equal(buy.amount1, 99500000000000n); // 0.0000995 ETH in, fee and tax included
  const price = (Number(buy.sqrtPriceX96) / 2 ** 96) ** 2;
  assert.ok(Math.abs(price / 1.738761665e-9 - 1) < 1e-9, String(price)); // postPrice 1738761665 / 1e18
  const sell = decodeSwap({ address: FLAP_PORTAL, topics: [FLAP_SELL], data: "0x000000000000000000000000000000000000000000000000000000006b0bcf310000000000000000000000005008d414eb3880a131e212b1092e513a1b647777000000000000000000000000e8852602f84e04e284286d8db01a41edd0ccefb0000000000000000000000000000000000000000000000ba2372b0b09d5ddc80000000000000000000000000000000000000000000000000000005366623dfffb000000000000000000000000000000000000000000000000000000de665b4fff0000000000000000000000000000000000000000000000000000000067a0c2a4" })!;
  assert.equal(sell.amount0, 54938379134740000000000n);
  assert.equal(sell.amount1, -91699199999995n); // what the seller got
  // anyone can emit this topic and name any token: only the portal's log is a trade
  assert.equal(decodeSwap({ address: "0x00000000000000000000000000000000000000aa", topics: [FLAP_BUY], data: "0x000000000000000000000000000000000000000000000000000000006b0bcc150000000000000000000000005008d414eb3880a131e212b1092e513a1b647777000000000000000000000000e8852602f84e04e284286d8db01a41edd0ccefb0000000000000000000000000000000000000000000000ba2372b0b0aa5f9214600000000000000000000000000000000000000000000000000005a7ea627b800000000000000000000000000000000000000000000000000000000e7aa9f1e000000000000000000000000000000000000000000000000000000000067a365c1" }), null);
  assert.equal(decodeSwap({ address: FLAP_PORTAL, topics: [FLAP_BUY], data: "0x000000000000000000000000000000000000000000000000000000006b0bcc150000000000000000000000005008d414eb3880a131e212b1092e513a1b647777000000000000000000000000e8852602f84e04e284286d8db01a41edd0ccefb0000000000000000000000000000000000000000000000ba2372b0b0aa5f9214600000000000000000000000000000000000000000000000000005a7ea627b800000000000000000000000000000000000000000000000000000000e7aa9f1e000000000000000000000000000000000000000000000000000000000067a365c1".slice(0, 2 + 64 * 6) }), null);
  assert.equal(flapCurveToken(TOKEN), null);
  assert.equal(flapCurveToken("0x" + "ab".repeat(32)), null); // a v4 poolId
});

const price = (sqrt: bigint | null) => (Number(sqrt) / 2 ** 96) ** 2;

test("hood.fun curve: the sell of 0x09b9566f… and the buy of 0xaa1a2866… (real logs): the trader's ETH, the curve's price after", () => {
  assert.equal(HOODFUN_TRADE, "0x2c76e7a47fd53e2854856ac3f0a5f3ee40d15cfaa82266357ea9779c486ab9c3"); // as observed
  const T1 = "0x11cf7dc7bbb7b4e331cd5688d02b71abec88600d", A1 = "0x1d626ce78f4302fccf16891873e63d57c7f6d5cf";
  const data = (...ws: bigint[]) => "0x" + ws.map(w).join("");
  const sell = decodeSwap({ address: HOODFUN_LAUNCHPAD, topics: [HOODFUN_TRADE, topicAddr(T1), topicAddr(A1)],
    data: data(0n, 98009759544891032n, 38966900000000000000000000n, 989997571160515n, 2810000242883948453n, 1144999901031282227569611550n) })!;
  assert.equal(sell.pool, flapCurveId(T1));
  assert.equal(sell.sender, A1);
  assert.equal(sell.amount0, 38966900000000000000000000n); // tokens into the launchpad (the Transfer leg)
  assert.equal(sell.amount1, -98009759544891032n); // ETH to the seller, net of the 1%
  assert.ok(Math.abs(price(sell.sqrtPriceX96) / (2.810000242883948453 / 1144999901.031282227569611550) - 1) < 1e-9);
  const T2 = "0xa9cb25ad4d5aeb60cf2969b393cfb106320c600d", A2 = "0xe2ce2ee20dab829db397b047fa4afae153a34833";
  const buy = decodeSwap({ address: HOODFUN_LAUNCHPAD, topics: [HOODFUN_TRADE, topicAddr(T2), topicAddr(A2)],
    data: data(1n, 10000000000000000n, 3207005237457493110644727n, 100000000000000n, 3156500000000000000n, 1019309361634722002217646124n) })!;
  assert.equal(buy.amount0, -3207005237457493110644727n); // tokens out (the Transfer leg)
  assert.equal(buy.amount1, 10000000000000000n); // the 0.01 ETH sent
  // only the launchpad's own log: the pool id comes from a topic anyone can write
  assert.equal(decodeSwap({ address: POOL, topics: [HOODFUN_TRADE, topicAddr(T2), topicAddr(A2)], data: data(1n, 1n, 1n, 0n, 1n, 1n) }), null);
});

test("Bags curve: the buy of 0x8581f56a… and the sell of 0x44f3e28b… (real logs): gross in less the refund, net out, the price word", () => {
  assert.equal(BAGS_BUY, "0x6d9c6fad0db13f6f7fca7124777996deaeb1949d0750a4874c18611ff5d436b9"); // as observed
  assert.equal(BAGS_SELL, "0x813ea2e4b7710a4562c34494d61d6e80fd2ba5105790f740fdcbf64f8b05b80d");
  const data = (...ws: bigint[]) => "0x" + ws.map(w).join("");
  const C1 = "0x3236be8188e3bf538afb970cdc5e445f780ddec3", B = "0xf0f545d30ffead691fdfec1520f4bdf572fc5348";
  const words = [15000000000000000n, 14700000000000000n, 11779465442676648427158855n, 300000000000000n, 112500000000000n, 150000000000000n, 0n, 1262178458n, 1032008413345202139451629024n, 1302578787878787878n];
  const buy = decodeSwap({ address: C1, topics: [BAGS_BUY, topicAddr(B), topicAddr(B)], data: data(...words) })!;
  assert.equal(buy.venue, "curve");
  assert.equal(buy.pool, C1);
  assert.equal(buy.amount0, -11779465442676648427158855n); // tokens out (the Transfer leg)
  assert.equal(buy.amount1, 15000000000000000n); // the 0.015 ETH sent, the 2% fee included
  assert.ok(Math.abs(price(buy.sqrtPriceX96) / 1.262178458e-9 - 1) < 1e-9);
  // a buy that fills the curve gets the rest back: the trader paid gross less the refund
  const over = words.slice(); over[6] = 5000000000000000n;
  assert.equal(decodeSwap({ address: C1, topics: [BAGS_BUY, topicAddr(B), topicAddr(B)], data: data(...over) })!.amount1, 10000000000000000n);
  const C2 = "0x5b0b47f88ef1a733f12309c6be73aa31f5dc6b3c", R = "0x9689992f5b5c09447f15906d8d11214944488341";
  const sell = decodeSwap({ address: C2, topics: [BAGS_SELL, topicAddr(R), topicAddr(R)],
    data: data(13858083984961145670949538n, 26037214036253833n, 25516469755528757n, 520744280725076n, 130186070181269n, 390558210543807n, 1848315748n, 852816388808228561742960601n, 1576273962106266257n) })!;
  assert.equal(sell.amount0, 13858083984961145670949538n); // tokens in (the Transfer leg)
  assert.equal(sell.amount1, -25516469755528757n); // net to the recipient
  assert.ok(Math.abs(price(sell.sqrtPriceX96) / 1.848315748e-9 - 1) < 1e-9);
});

test("Clink curve: a buy, a sell to another wallet and the buy that sells it out (the real contract, simulated on our node): the trader's quote, the curve's price after", () => {
  const T = "0xfc9d24cd983faf1819861e843a6de42a8cb11727", A = "0x51e0000000000000000000000000000000005e11", B = "0x51e0000000000000000000000000000000005e12";
  const log = (ws: bigint[], to = A, address = CLINK_CURVE) => ({ address, topics: [CLINK_TRADE, topicAddr(T), topicAddr(A), topicAddr(to)], data: "0x" + ws.map(w).join("") });
  const V = 1333333333333333334n, own = (reserve: bigint, sold: bigint) => Number(V + reserve) / (16e27 / 15 - Number(sold)); // curveOf(T).virtualQuote
  const buy = [1n, 29700000000000000n, 23242278251938079272582094n, 300000000000000n, 29700000000000000n, 23242278251938079272582094n], sell = [0n, 15938669954665846n, 12345678000000000000000001n, 159386699546659n, 13761330045334154n, 10896600251938079272582093n], last = [1n, 3986238669954665846n, 789103399748061920727417907n, 40265037070249150n, 4000000000000000000n, 800000000000000000000000000n];
  assert.equal(CLINK_TRADE, "0x9b016afcca5988aae8f0eee879e9fd68c4fe9e78be6663184e482592e52c00a5");
  const b = decodeSwap(log(buy))!, s = decodeSwap(log(sell, B))!, x = decodeSwap(log(last))!;
  assert.equal(b.venue, "curve"); assert.equal(b.pool, clinkCurveId(T)); assert.equal(clinkCurveToken(b.pool), T);
  assert.equal(flapCurveToken(b.pool), null); assert.equal(clinkCurveToken(flapCurveId(T)), null); assert.equal(clinkCurveToken(T), null);
  assert.equal(b.amount1, 30_000_000_000_000_000n); // the 0.03 ETH sent, fee included
  assert.equal(b.amount0, -buy[2]);
  assert.equal(s.sender, A); assert.equal(s.recipient, B);
  assert.equal(s.amount0, sell[2]); assert.equal(s.amount1, -(sell[1] - sell[3])); // what the seller got
  assert.equal(x.amount1, last[1] + last[3]); assert.equal(last[4], 4_000_000_000_000_000_000n); // 5 ETH sent, the rest came back
  for (const [d, ws] of [[b, buy], [s, sell], [x, last]] as const) assert.ok(Math.abs(price(d.sqrtPriceX96) / own(ws[4], ws[5]) - 1) < 1e-9);
  // everything sold back, or too few units to divide by: no price word
  assert.equal(decodeSwap(log([0n, 100n, 10n ** 24n, 1n, 3n, 0n]))!.sqrtPriceX96, null);
  assert.equal(decodeSwap(log([1n, 100n, 10n ** 18n, 1n, 100n, 10n ** 18n]))!.sqrtPriceX96, null);
  assert.equal(decodeSwap(log(buy, A, POOL)), null); // only the contract's own log
});

test("decodeSwap maker: a fill of 2,000 USDG for 14.7 USO (0xf28fe1db…, its Transfers say the same); the pool is the pair", () => {
  const MAKER = "0x6f2ae7645a84b8f6fa27f4262919e5075864d8b8", USDG = "0x5fc5360d0400a0fd4f2af552add042d716f1d168", USO = "0xa30fa36db767ad9ed3f7a60fc79526fb4d56d344", SENDER = "0x0baa5c5de5ecfa2bc654abb829d60adbd0ea172a";
  const log = { address: MAKER, topics: [SWAP_MAKER, topicAddr(SENDER), topicAddr(USDG), topicAddr(USO)], data: "0x" + w(2000000000n) + w(0xcc035a3435f0fd20n) + w(BigInt(SENDER)) };
  const s = decodeSwap(log)!, back = decodeSwap({ ...log, topics: [SWAP_MAKER, topicAddr(SENDER), topicAddr(USO), topicAddr(USDG)] })!;
  assert.deepEqual([s.venue, s.recipient, s.amount0, s.amount1], ["omm", SENDER, 2000000000n, -14700692788957216032n]); // USDG sorts first
  assert.deepEqual([back.pool, back.amount0, back.amount1], [s.pool, -14700692788957216032n, 2000000000n]); // the other way: the same pool
  assert.ok(isMakerPool(s) && s.pool === makerPoolId(MAKER, USO, USDG) && s.pool !== makerPoolId(POOL, USO, USDG) && !flapCurveToken(s.pool) && !clinkCurveToken(s.pool));
  assert.equal(isMakerPool({ venue: "omm", pool: MAKER }), false); // a Metric pool is a contract
  assert.equal(decodeSwap({ ...log, topics: log.topics.slice(0, 3) }), null);
});
