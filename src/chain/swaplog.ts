// Swap logs, decoded once, for everyone who reads them.
//
// A live WebSocket receives every Swap in every pool the
// book holds, and paid for the bytes. It used to take one word — the price —
// and drop the rest. Decoded here in full so the same bytes can be stored
// (pool_swaps, migration 083) and read by whatever needs a trade: the tape,
// the chart, backtests.
//
// Amounts are kept AS EMITTED. The venues disagree on whose side a delta is
// counted from, and normalising it here without checking against a known
// transaction would store a guess as a fact — a consumer normalises where it
// reads, with a test. v2 has no signed amounts, so its in/out pairs are stored
// as in − out per token.
import { toEventSelector } from "viem";
import { CLINK_CURVE, FLAP_PORTAL, HOODFUN_LAUNCHPAD, clinkCurveId, flapCurveId, makerPoolId } from "./constants.ts";

export const SWAP_V2 = toEventSelector("Swap(address,uint256,uint256,uint256,uint256,address)");
export const SWAP_V3 = toEventSelector("Swap(address,address,int256,int256,uint160,uint128,int24)");
export const SWAP_V4 = toEventSelector("Swap(bytes32,address,int128,int128,uint160,uint128,int24,uint24)");
// PancakeSwap v3 and its forks: v3's event plus two protocol-fee words, the first five words as v3's (~24K swaps a day,
// 2026-10-30 survey); stored as v3: the pools answer v3's slot0/liquidity/ticks and their factory's getPool.
export const SWAP_PANCAKE_V3 = toEventSelector("Swap(address,address,int256,int256,uint160,uint128,int24,uint128,uint128)");

// A Pons v2 bonding curve (one contract per token; topics: sender, recipient). Buy data: quote in (net of fees), tokens
// out, then two fee words; Sell: tokens in, quote out (net), two fee words. Checked against the Transfer legs of
// 0x08f1387c… (curve → buyer = tokens out) and 0xae3a30b4… (seller → curve = tokens in), 2026-10-31.
export const PONS_CURVE_BUY = "0xec36bf571f136799e8dc0b0b8bea4b04d8bd3d43de838aab0d5fc21d4cbfc455";
export const PONS_CURVE_SELL = "0x8113d738abdcb6b38357e9d53a54a7157861a09031b453651f0fe7fe151f59df";

// A Flap bonding curve, inside the portal (Sourcify-verified "Portal" ABI): TokenBought/TokenSold(ts, token, buyer|seller,
// amount, eth, fee, postPrice), nothing indexed. `eth` is in the token's quote (native ETH for 99.8%): what the buyer paid,
// fee and the token's tax included, or what the seller got, net of both; `fee` is the portal's 1% alone, a tax token's 3%
// goes unnamed. So the amounts are the trader's (the worth of the trade) and the price is postPrice, the curve's price
// after the trade: quote per token ×1e18 with the quote taken as 18 decimals whatever it has (a USDG-quoted curve:
// 3.47e12 for 3.6e-6 USDG a token). Checked 2026-11-29 against the legs of 0x695d9e5e… (buy: 0.0000995 ETH in, 54,938.38
// tokens out) and 0x6a56cda6… (sell: the same tokens in, 0.0000917 ETH out). Only the portal's own logs count: the pool
// id comes from the data, so anyone else's log with this topic could name any token.
export const FLAP_BUY = toEventSelector("TokenBought(uint256,address,address,uint256,uint256,uint256,uint256)");
export const FLAP_SELL = toEventSelector("TokenSold(uint256,address,address,uint256,uint256,uint256,uint256)");

// hood.fun's curves live inside its launchpad ("HoodCustomLaunchpad", Sourcify exact match), a curve's pool the same id
// under it as Flap's under the portal: Trade(token indexed, trader indexed, isBuy, ethAmount, tokenAmount, fee,
// virtualEthAfter, virtualTokensAfter). ethAmount is the trader's: what a buyer sent, fee included, or what a seller got,
// net of the 1%. The price is the curve's own after the trade, virtual ETH per virtual token (both 18 decimals: the quote
// is native ETH). Checked 2026-11-29 against 0x09b9566f… (sell: 38,966,900 tokens to the launchpad, 0.0980 ETH named, the
// constant product's 0.0990 less 1%) and 0xaa1a2866… (buy: the 0.01 ETH sent, 3,207,005 tokens out). The launchpad's logs only.
export const HOODFUN_TRADE = toEventSelector("Trade(address,address,bool,uint256,uint256,uint256,uint256,uint256)");

// A Bags bonding curve (one BeaconProxy per token; both factories' curves emit these; "BagsBondingCurve", Sourcify exact
// match of the first beacon's implementation 0x419890a2…): TokensBought(buyer indexed, recipient indexed, grossQuoteIn,
// netQuoteIn, tokensOut, feeQuote, vaultFeeQuote, creatorFeeWETH, refundQuote, price, virtualTokenReserves,
// virtualQuoteReserves), TokensSold(seller indexed, recipient indexed, tokensIn, grossQuoteOut, netQuoteToRecipient,
// feeQuote, vaultFeeQuote, creatorFeeWETH, price, vToken, vQuote). The trader's amounts: gross in less the refund (the
// source sends back what the graduation threshold has no room for), net out. price is the curve's after the trade:
// virtual quote × 1e18 / virtual tokens, raw units. Checked 2026-11-29 against the legs of 0x8581f56a… (buy: 0.015 ETH
// sent, 11,779,465 tokens out) and 0x44f3e28b… (sell: 13,858,084 tokens in, 0.02552 ETH out of 0.02604 gross).
export const BAGS_BUY = toEventSelector("TokensBought(address,address,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)");
export const BAGS_SELL = toEventSelector("TokensSold(address,address,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)");

// Clink's curves live inside ClinkCurve (Sourcify exact match): CurveTrade(token indexed, trader indexed, recipient indexed,
// isBuy, quoteAmount, tokenAmount, fee, reserve, sold). quoteAmount is what the reserve gained or gave, so the trader's is
// that plus the fee on a buy, less it on a sell; reserve and sold are after the trade. The price is the curve's after the
// trade, x / y with x = virtualQuote + reserve and y = Y - sold (Y = 16/15 of the 1e27 supply). The log doesn't carry
// virtualQuote, but x * y never changes (virtualQuote * Y at the start), which makes the price reserve * Y / (sold * y). The
// contract rounds in its own favour, up to a unit of the quote per sell, so under CLINK_MIN units in the reserve (or with all
// sold back) there is no price word and the trade's own price stands. The curve's own log only: the pool id comes from a topic.
export const CLINK_TRADE = toEventSelector("CurveTrade(address,address,address,bool,uint256,uint256,uint256,uint256,uint256)");
const CLINK_Y = 16e27 / 15, CLINK_MIN = 1_000_000n;

// Metric OMM (an oracle-priced bin market maker; ~35K swaps a day in 78 pools, 2026-10-31): Swap(sender, recipient,
// details, amountDeltas, platformFees), amountDeltas packing amount0 (high 128 bits) and amount1 (low), both signed and
// pool-side like v3's (MetricOmmPool.sol on Sourcify; checked against the Transfer legs of 0x88492ce2…, 2026-10-31).
// No price word: its price is the execution price, as v2's.
export const SWAP_METRIC = toEventSelector("Swap(address,address,uint256,uint256,uint256)");

// A market maker whose router logs each fill (found 2027-01-01 through sales we had no row for; $4-6M a weekday since
// 2026-12-21, 42 tokens in one contract, 0x6f2ae764…, and nine small ones): (sender, tokenIn, tokenOut indexed; amountIn,
// amountOut, recipient). Unverified, so the event's name is unknown and the topic is written out; its fields checked against
// the Transfers of all 3,706 fills of a day: one vault took exactly amountIn and gave exactly amountOut. The vault is not the
// contract that logs (prices.ts unpaid). One contract trades many pairs, so its pools are ids: makerPoolId.
export const SWAP_MAKER = "0x1eeaa4acf3c225a4033105c2647625dbb298dec93b14e16253c4231e26c02b1d";

export type SwapLog = {
  /** curve: amounts are curve-side in − out like v2, amount0 the token and amount1 the pair token (its pools row). */
  venue: "v2" | "v3" | "v4" | "curve" | "omm";
  /** v2/v3: the pool contract; v4: the poolId (the PoolManager emits for every pool). */
  pool: string;
  sender: string;
  /** v2 `to`, v3 `recipient`; v4 names none. */
  recipient: string | null;
  amount0: bigint;
  amount1: bigint;
  /** null on v2: a pair has no price word. A Flap curve: its postPrice as a sqrt price over 18 quote decimals (above);
   *  a hood.fun, Bags or Clink curve: its price after the trade as a sqrt price, raw quote per raw token. */
  sqrtPriceX96: bigint | null;
  liquidity: bigint | null;
  tick: number | null;
  /** v4 only: the fee the swap actually paid, in hundredths of a bip. */
  fee: number | null;
};

const word = (hex: string, i: number) => hex.slice(64 * i, 64 * (i + 1));
const uint = (w: string) => BigInt("0x" + w);
/** A curve's price (quote per token) as a v3-style sqrt price word. */
const sqrtX96 = (price: number) => BigInt(Math.round(Math.sqrt(price) * 2 ** 96));
// ABI sign-extends every intN to 256 bits, so one rule decodes int24, int128 and int256.
const int = (w: string) => { const v = uint(w); return v >= 1n << 255n ? v - (1n << 256n) : v; };
const addr = (topic: string | undefined) => (topic ? "0x" + topic.slice(-40).toLowerCase() : "");

/** PURE. A Swap log (or a curve trade) in full, or null when it is none of them or is malformed. */
export function decodeSwap(log: { address: string; topics: string[]; data: string }): SwapLog | null {
  const t0 = (log.topics[0] ?? "").toLowerCase();
  const hex = log.data.startsWith("0x") ? log.data.slice(2) : log.data;
  try {
    if (t0 === SWAP_V3 || t0 === SWAP_PANCAKE_V3) {
      if (hex.length < 64 * 5 || log.topics.length < 3) return null;
      return {
        venue: "v3", pool: log.address.toLowerCase(), sender: addr(log.topics[1]), recipient: addr(log.topics[2]),
        amount0: int(word(hex, 0)), amount1: int(word(hex, 1)), sqrtPriceX96: uint(word(hex, 2)), liquidity: uint(word(hex, 3)),
        tick: Number(int(word(hex, 4))), fee: null,
      };
    }
    if (t0 === SWAP_V4) {
      if (hex.length < 64 * 6 || log.topics.length < 3) return null;
      return {
        venue: "v4", pool: (log.topics[1] ?? "").toLowerCase(), sender: addr(log.topics[2]), recipient: null,
        amount0: int(word(hex, 0)), amount1: int(word(hex, 1)), sqrtPriceX96: uint(word(hex, 2)), liquidity: uint(word(hex, 3)),
        tick: Number(int(word(hex, 4))), fee: Number(uint(word(hex, 5))),
      };
    }
    if (t0 === SWAP_V2) {
      if (hex.length < 64 * 4 || log.topics.length < 3) return null;
      return {
        venue: "v2", pool: log.address.toLowerCase(), sender: addr(log.topics[1]), recipient: addr(log.topics[2]),
        amount0: uint(word(hex, 0)) - uint(word(hex, 2)), amount1: uint(word(hex, 1)) - uint(word(hex, 3)),
        sqrtPriceX96: null, liquidity: null, tick: null, fee: null,
      };
    }
    if (t0 === SWAP_METRIC) {
      if (hex.length < 64 * 3 || log.topics.length < 3) return null;
      const d = uint(word(hex, 1)), i128 = (v: bigint) => (v >= 1n << 127n ? v - (1n << 128n) : v), M = (1n << 128n) - 1n;
      return {
        venue: "omm", pool: log.address.toLowerCase(), sender: addr(log.topics[1]), recipient: addr(log.topics[2]),
        amount0: i128(d >> 128n), amount1: i128(d & M), sqrtPriceX96: null, liquidity: null, tick: null, fee: null,
      };
    }
    if (t0 === SWAP_MAKER) {
      if (hex.length < 64 * 3 || log.topics.length < 4) return null;
      const i = addr(log.topics[2]), o = addr(log.topics[3]), paid = uint(word(hex, 0)), got = uint(word(hex, 1)), first = i < o;
      if (i === o) return null;
      return {
        venue: "omm", pool: makerPoolId(log.address, i, o), sender: addr(log.topics[1]), recipient: "0x" + word(hex, 2).slice(24).toLowerCase(),
        amount0: first ? paid : -got, amount1: first ? -got : paid, sqrtPriceX96: null, liquidity: null, tick: null, fee: null,
      };
    }
    if (t0 === PONS_CURVE_BUY || t0 === PONS_CURVE_SELL) {
      if (hex.length < 64 * 2 || log.topics.length < 3) return null;
      const a = uint(word(hex, 0)), b = uint(word(hex, 1)), buy = t0 === PONS_CURVE_BUY;
      return {
        venue: "curve", pool: log.address.toLowerCase(), sender: addr(log.topics[1]), recipient: addr(log.topics[2]),
        amount0: buy ? -b : a, amount1: buy ? a : -b, sqrtPriceX96: null, liquidity: null, tick: null, fee: null,
      };
    }
    if ((t0 === FLAP_BUY || t0 === FLAP_SELL) && log.address.toLowerCase() === FLAP_PORTAL) {
      if (hex.length < 64 * 7) return null;
      const who = "0x" + word(hex, 2).slice(24), amount = uint(word(hex, 3)), quote = uint(word(hex, 4)), buy = t0 === FLAP_BUY;
      return {
        venue: "curve", pool: flapCurveId("0x" + word(hex, 1).slice(24)), sender: who, recipient: who,
        amount0: buy ? -amount : amount, amount1: buy ? quote : -quote,
        sqrtPriceX96: sqrtX96(Number(uint(word(hex, 6))) / 1e18), liquidity: null, tick: null, fee: null,
      };
    }
    if (t0 === HOODFUN_TRADE && log.address.toLowerCase() === HOODFUN_LAUNCHPAD) {
      if (hex.length < 64 * 6 || log.topics.length < 3) return null;
      const who = addr(log.topics[2]), buy = uint(word(hex, 0)) === 1n, eth = uint(word(hex, 1)), amount = uint(word(hex, 2));
      return {
        venue: "curve", pool: flapCurveId(addr(log.topics[1])), sender: who, recipient: who,
        amount0: buy ? -amount : amount, amount1: buy ? eth : -eth,
        sqrtPriceX96: sqrtX96(Number(uint(word(hex, 4))) / Number(uint(word(hex, 5)))), liquidity: null, tick: null, fee: null,
      };
    }
    if (t0 === CLINK_TRADE && log.address.toLowerCase() === CLINK_CURVE) {
      if (hex.length < 64 * 6 || log.topics.length < 4) return null;
      const [quote, amount, fee, reserve, sold] = [1, 2, 3, 4, 5].map((i) => uint(word(hex, i))), buy = uint(word(hex, 0)) === 1n;
      return {
        venue: "curve", pool: clinkCurveId(addr(log.topics[1])), sender: addr(log.topics[2]), recipient: addr(log.topics[3]),
        amount0: buy ? -amount : amount, amount1: buy ? quote + fee : fee - quote,
        sqrtPriceX96: reserve >= CLINK_MIN && sold > 0n ? sqrtX96((Number(reserve) * CLINK_Y) / (Number(sold) * (CLINK_Y - Number(sold)))) : null,
        liquidity: null, tick: null, fee: null,
      };
    }
    if (t0 === BAGS_BUY || t0 === BAGS_SELL) {
      const buy = t0 === BAGS_BUY;
      if (hex.length < 64 * (buy ? 10 : 9) || log.topics.length < 3) return null;
      const tokens = uint(word(hex, buy ? 2 : 0)), quote = buy ? uint(word(hex, 0)) - uint(word(hex, 6)) : uint(word(hex, 2));
      return {
        venue: "curve", pool: log.address.toLowerCase(), sender: addr(log.topics[1]), recipient: addr(log.topics[2]),
        amount0: buy ? -tokens : tokens, amount1: buy ? quote : -quote,
        sqrtPriceX96: sqrtX96(Number(uint(word(hex, buy ? 7 : 6))) / 1e18), liquidity: null, tick: null, fee: null,
      };
    }
    return null;
  } catch { return null; }
}
