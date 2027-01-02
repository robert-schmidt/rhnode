// Token cards: the facts about a token that apps and the explorer show, from ClickHouse and the main pool's state at
// the tip. Read by the API (GET /v1/tokens/{t}, POST /v1/tokens) and the explorer's token pages. Definitions (2026-10-31):
// - main pool: a launchpad token's own market (official: true), never another pool: Pons v2's curve until it graduates, then
//   the meme-hook v4 pool created in the graduation's block (decoys use that hook too); Flap's and hood.fun's migration pool
//   (their curve inside the portal / launchpad before that), as is Clink's v2 pair; Bags'
//   poolId from TokenCreated. Any other token: against a quote asset,
//   verified first, then most net USD volume in 24 h, then most ever (1-minute candles);
// - net volume: a tx's swaps in one pool count as what is left after buys and sells cancel (a same-tx round trip, wash,
//   counts ~0); the *_raw_usd fields keep the gross, so wash shows as the gap;
// - a main pool against a non-quote token is priced through it (quote_via: its last hour's USD price, the projector's
//   bridge rule in projector/prices.ts); without such a price, the pool has none;
// - liquidity_usd from the pool's state at the tip: a bonding curve's real quote balance (price: its last trade; Clink's: the curve's own, so before any trade too); v2 reserves; v3 and v4 active liquidity (the tokens the positions
//   hold within ×/÷10,000 of the price, by a walk over the initialized ticks: a full-range pool gives its reserves, a
//   one-tick position its real size, not its virtual reserves); a Metric OMM pool's both balances (price: its last trade); liquidity_quote_usd the quote side alone (what a sell
//   meets: a one-sided pool has a large liquidity_usd and almost none of it); v3 also liquidity_balances_usd (all it holds);
// - top10 and circulating leave out protocol addresses (chain/protocol.ts), the token's own pools and hooks, its launchpad curve and
//   the token contract; lockers are locked_supply, 0xdead burned_supply; pools count as circulating;
// - h24/h6/h1 buys/sells/buyers/sellers by the trader (ev_trades), volume (net and raw) from priced swaps; price_change_pct
//   the main pool's price now against its last 1-minute close 1/6/24 h ago (null with no trade before); top_wallet is the
//   trader with the most 24 h trade USD and its share (wash across many txs by one wallet shows as a share near 1);
// - fdv_usd is the main pool's price times total supply, market_cap_usd times circulating supply (complete tokens only);
//   set against liquidity_quote_usd they show a price nobody can sell into (a $1 pool pricing a token at millions);
// - block is what ingest holds; price_block the projector's cursor (prices, trades, candles, volumes are as of it: a
//   stalled projector shows as price_block falling behind block);
// - anything not known is null, never 0 (a token whose history isn't complete has null holder fields).
import { parseAbi } from "viem";
import { rows } from "./ch.ts";
import { PROTOCOL } from "./chain/protocol.ts";
import { CLINK_CURVE, FLAP_PORTAL, HOODFUN_LAUNCHPAD, MULTICALL3, NATIVE_ETH, PONS_V2_MEME_HOOK, USDG, V4_STATE_VIEW, WETH, clinkCurveToken, flapCurveId, flapCurveToken, isMakerPool } from "./chain/constants.ts";
import { bridgesNow, QUOTE_DECIMALS, sides } from "./projector/prices.ts";
import { multicall, type Call } from "./projector/pools.ts";
import type { Client } from "./chain/upstream.ts";

export type Up = Pick<Client, "call">;
export type Card = Record<string, unknown>;

export const ADDR = /^0x[0-9a-f]{40}$/;
const DEAD = "0x000000000000000000000000000000000000dead";
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const MC3 = parseAbi(["function getEthBalance(address) view returns (uint256)"]);
// Flap's portal, per token (Sourcify-verified ABI; the struct is all static words, so it reads as a flat tuple): word 1 is
// the quote the curve holds, 0 once the token went to a DEX
const FLAP = parseAbi(["function getTokenV2(address) view returns (uint8, uint256, uint256, uint256, uint8, uint256, uint256)"]);
// hood.fun's launchpad: a curve's state, word 2 its real ETH
const HOODFUN = parseAbi(["function curves(address) view returns (uint128, uint128, uint128, uint128, address, uint48, bool, bool, uint16)"]);
// Clink's: its first 9 words, 1 the phase (1 trading, 2 sold out, 3 listed), 4 the quote raised, 7 the virtual quote, 8 the tokens sold
const CLINK = parseAbi(["function curveOf(address) view returns (address, uint8, uint40, uint40, uint128, uint128, uint128, uint128, uint128)"]);
/** PURE. A Clink curve's own price, raw quote per raw token (swaplog.ts CLINK_TRADE); null once it is listed. */
export const clinkPrice = (c: readonly bigint[]) => (Number(c[1]) === 1 || Number(c[1]) === 2 ? Number(c[7] + c[4]) / (16e27 / 15 - Number(c[8])) : null);
const V2 = parseAbi(["function getReserves() view returns (uint112, uint112, uint32)"]);
// only the first two words: v3 forks disagree on the rest of slot0
const V3 = parseAbi(["function slot0() view returns (uint160, int24)", "function liquidity() view returns (uint128)",
  "function tickBitmap(int16) view returns (uint256)", "function ticks(int24) view returns (uint128, int128)"]);
const SV = parseAbi(["function getSlot0(bytes32) view returns (uint160, int24)", "function getLiquidity(bytes32) view returns (uint128)",
  "function getTickBitmap(bytes32, int16) view returns (uint256)", "function getTickLiquidity(bytes32, int24) view returns (uint128, int128)"]);
// per token and pool, 24 h of priced swaps: net (each tx's buys and sells in the pool cancel) and raw USD
export const NET24 = `SELECT token, pool, any(qt) AS q, sum(abs(nt)) AS nv, sum(gr) AS rv,
    sumIf(abs(nt), tm >= now() - INTERVAL 6 HOUR) AS nv6, sumIf(gr, tm >= now() - INTERVAL 6 HOUR) AS rv6,
    sumIf(abs(nt), tm >= now() - INTERVAL 1 HOUR) AS nv1, sumIf(gr, tm >= now() - INTERVAL 1 HOUR) AS rv1
  FROM (SELECT token, pool, tx_hash, any(quote) AS qt, min(time) AS tm,
    sum(if(quote_delta > 0, usd, -usd) * sign) AS nt, sum(usd * sign) AS gr FROM ev_prices
    WHERE token IN {t:Array(String)} AND time >= now() - INTERVAL 1 DAY GROUP BY token, pool, tx_hash) GROUP BY token, pool`;
// Per launchpad token (only tokens of Pons v2, Bags, Flap, hood.fun and Clink's curves get an entry), its own market (op; '' when it has
// none yet). PREWHERE before FINAL: token and kind are in kept_launches' key, so every version of a row has them and
// filtering before the merge keeps FINAL's answer (8.6 s / 300 MiB -> 2.4 s / 62 MiB for 50 tokens, 2026-11-01).
// The launch and migration rows come from one read, and pools (the graduated Pons pool, by hook and tokens) is read only
// for Pons tokens that migrated: one query that joined both reads and always scanned pools took 944K rows for 8 tokens,
// 374K of them pools (2026-11-06 15:20).
export async function official(t: string[]): Promise<Map<string, string>> {
  if (!t.length) return new Map();
  const rs = await rows<{ token: string; kind: string; source: string; block: string; detail: string }>(
    `SELECT token, toString(kind) AS kind, source, toString(block) AS block, detail FROM kept_launches FINAL
     PREWHERE token IN {t:Array(String)} AND kind IN ('launch', 'migration') WHERE sign = 1
       AND (kind = 'migration' OR source IN ('pons-v2', 'bags', 'flap', 'hood-fun', 'clink')) ORDER BY block LIMIT 1 BY token, kind`, { t });
  const L = new Map(rs.filter((r) => r.kind === "launch").map((r) => [r.token, r])), M = new Map(rs.filter((r) => r.kind === "migration").map((r) => [r.token, r]));
  const field = (detail: string | undefined, k: string) => { try { const v = JSON.parse(detail || "{}")[k]; return typeof v === "string" ? v : ""; } catch { return ""; } };
  const grad = [...L.values()].filter((l) => l.source === "pons-v2" && M.has(l.token)).map((l) => l.token);
  const G = new Map<string, string>();
  if (grad.length) for (const g of await rows<{ tk: string; pool: string; created_block: string }>(
    `SELECT DISTINCT tk, pool, toString(created_block) AS created_block FROM pools ARRAY JOIN [token0, token1] AS tk WHERE hooks = '${PONS_V2_MEME_HOOK}'
     AND tk IN {t:Array(String)} AND (token0 IN {t:Array(String)} OR token1 IN {t:Array(String)})`, { t: grad }))
    if (g.created_block === M.get(g.tk)?.block && !G.has(g.tk)) G.set(g.tk, g.pool);
  // Bags (first factory): the v4 pool named at launch exists once the curve has migrated into it (28 of 5,040 on
  // 2026-11-29); until then the market is the curve (a launch read before 2026-11-29 names none until it is re-read)
  const bags = [...L.values()].filter((l) => l.source === "bags").map((l) => field(l.detail, "poolId")).filter(Boolean);
  const live = new Set(bags.length ? (await rows<{ pool: string }>("SELECT DISTINCT pool FROM pools PREWHERE pool IN {p:Array(String)}", { p: bags })).map((r) => r.pool) : []);
  // Bags' second factory names no pool we trust at launch: such a token's market comes from its trades, like any token's.
  // Clink's v4 and v3 factories open the coin in a pool (no curve in the launch): from its trades too.
  return new Map([...L.values()].filter((l) => (l.source !== "bags" || field(l.detail, "poolId")) && (l.source !== "clink" || field(l.detail, "curve"))).map((l) => [l.token,
    l.source === "pons-v2" ? (M.has(l.token) ? G.get(l.token) ?? "" : field(l.detail, "curve"))
      : l.source === "bags" ? (live.has(field(l.detail, "poolId")) ? field(l.detail, "poolId") : field(l.detail, "curve") || field(l.detail, "poolId"))
      // Flap, hood.fun: the token's curve inside the portal / launchpad until a migration names a pool
      : (l.source === "flap" || l.source === "hood-fun") && !M.has(l.token) ? flapCurveId(l.token)
      : l.source === "clink" && !M.has(l.token) ? field(l.detail, "curve")
      : field(M.get(l.token)?.detail, "pool")]));
}
const BAND = 92_103, MAX_TICK = 887_272; // ln(10,000) / ln(1.0001) ticks each side
const LAUNCHPADS = [...PROTOCOL.values()].filter((e) => e.kind === "launchpad").map((e) => e.address);
const LOCKERS = [...PROTOCOL.values()].filter((e) => e.kind === "locker").map((e) => e.address);

let ethUsd: { v: number | null; at: number } = { v: null, at: 0 };
async function eth(): Promise<number | null> {
  if (Date.now() - ethUsd.at < 10_000) return ethUsd.v;
  const [r] = await rows<{ p: number }>(`SELECT price AS p FROM ev_prices WHERE time > now() - INTERVAL 1 HOUR AND token IN ({w:String}, {n:String})
    AND quote = {u:String} AND verified = 1 ORDER BY block DESC, log_index DESC LIMIT 1`, { w: WETH, n: NATIVE_ETH, u: USDG });
  ethUsd = { v: r ? Number(r.p) : ethUsd.v, at: Date.now() };
  return ethUsd.v;
}

const pct = (a: bigint, of: bigint) => (of > 0n ? Number((a * 1_000_000n) / of) / 10_000 : null);
const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);

type Pool = { token: string; pool: string; venue: string; v24: number; raw24: number; v: number; verified: number; official: number; token0: string; token1: string; created_block: string; spacing: number; manager?: string; hooks?: string };
type Mid = { price: number | null; liquidityUsd: number | null; quoteUsd: number | null; kind: "reserves" | "active" | "curve" | "balances"; balancesUsd: number | null };

/** PURE. Price (quote per token, human units) and liquidity from a pool's state at the tip. */
export function poolState(venue: string, tokenIs0: boolean, dt: number | null, dq: number, quoteUsd: number | null,
  s: { r0?: bigint; r1?: bigint; sqrt?: bigint; L?: bigint; b0?: bigint; b1?: bigint; band?: [number, number]; q?: bigint; own?: number | null; last?: number | null }): Mid | null {
  const usd = (quoteRaw: number) => (quoteUsd == null ? null : (2 * quoteRaw / 10 ** dq) * quoteUsd);
  // A bonding curve's price is its last trade, or its own where that was read (`own`, raw); its liquidity is the quote it
  // really holds, which is all a seller can be paid from.
  if (venue === "curve") {
    if (s.q == null) return null;
    const q = quoteUsd == null ? null : (Number(s.q) / 10 ** dq) * quoteUsd;
    return { price: s.own != null && dt != null && tokenIs0 ? s.own * 10 ** (dt - dq) : s.last ?? null, liquidityUsd: q, quoteUsd: q, kind: "curve", balancesUsd: null };
  }
  // Metric OMM: the price is an oracle's, so its last trade; liquidity what the pool holds of both tokens
  if (venue === "omm") {
    if (s.b0 == null || s.b1 == null) return null;
    const [bt, bq] = tokenIs0 ? [s.b0, s.b1] : [s.b1, s.b0], last = s.last ?? null;
    const q = quoteUsd == null ? null : (Number(bq) / 10 ** dq) * quoteUsd;
    const t = q == null || last == null || dt == null ? null : (Number(bt) / 10 ** dt) * last * quoteUsd!;
    return { price: last, liquidityUsd: q != null && t != null ? q + t : null, quoteUsd: q, kind: "balances", balancesUsd: null };
  }
  if (venue === "v2") {
    if (!s.r0 || !s.r1) return null;
    const [rt, rq] = tokenIs0 ? [s.r0, s.r1] : [s.r1, s.r0];
    const q = usd(Number(rq));
    return { price: dt == null ? null : (Number(rq) / Number(rt)) * 10 ** (dt - dq), liquidityUsd: q, quoteUsd: q == null ? null : q / 2, kind: "reserves", balancesUsd: null };
  }
  if (!s.sqrt || s.L == null) return null;
  const sp = Number(s.sqrt) / 2 ** 96, P = sp * sp; // token1 per token0, raw
  const price = dt == null ? null : (tokenIs0 ? P : 1 / P) * 10 ** (dt - dq);
  const value = (a0: number, a1: number) => {
    if (price == null || quoteUsd == null || dt == null) return null;
    const [at, aq] = tokenIs0 ? [a0, a1] : [a1, a0];
    return ((at / 10 ** dt) * price + aq / 10 ** dq) * quoteUsd;
  };
  const aq = s.band && (tokenIs0 ? s.band[1] : s.band[0]);
  return { price, liquidityUsd: s.band ? value(...s.band) : null, quoteUsd: aq != null && quoteUsd != null ? (aq / 10 ** dq) * quoteUsd : null, kind: "active",
    balancesUsd: venue === "v3" && s.b0 != null && s.b1 != null ? value(Number(s.b0), Number(s.b1)) : null };
}

/** PURE. Is the active liquidity what a pool's remembered ticks say it is at this tick? No: a position came or went since. */
export function sameLayout(c: { tick: number; L: bigint; net: Map<number, bigint> }, tick: number, L: bigint): boolean {
  let l = c.L;
  for (const [t, n] of c.net) { if (t > c.tick && t <= tick) l += n; else if (t <= c.tick && t > tick) l -= n; }
  return l === L;
}

/** PURE. Raw token0/token1 amounts the liquidity of a v3/v4 pool holds between ticks lo and hi: from the current price,
 *  up across the initialized ticks above (liquidityNet added) in token0, down across those at or below (subtracted) in token1. */
export function band(sqrtX96: bigint, tick: number, L: bigint, net: Map<number, bigint>, lo: number, hi: number): [number, number] {
  const sq = (t: number) => 1.0001 ** (t / 2), sp = Number(sqrtX96) / 2 ** 96, ts = [...net.keys()].sort((a, b) => a - b);
  let a0 = 0, a1 = 0, l = L, p = sp;
  const pos = (x: bigint) => (x > 0n ? x : 0n); // price, liquidity and ticks are read a moment apart: a position moved in between must not count below 0
  for (const t of [...ts.filter((t) => t > tick && t < hi), hi]) { const q = sq(t); if (q > p) a0 += Number(l) * (1 / p - 1 / q); p = q; l = pos(l + (net.get(t) ?? 0n)); }
  l = L; p = sp;
  for (const t of [...ts.filter((t) => t <= tick && t > lo).reverse(), lo]) { const q = sq(t); if (q < p) a1 += Number(l) * (p - q); p = q; l = pos(l - (net.get(t) ?? 0n)); }
  return [a0, a1];
}

const WINDOWS = [["24", "INTERVAL 1 DAY"], ["6", "INTERVAL 6 HOUR"], ["1", "INTERVAL 1 HOUR"]] as const;

// pool → its initialized ticks' liquidityNet over [lo, hi] as read at `at` around `tick` (see build)
const ticks = new Map<string, { at: number; tick: number; L: bigint; lo: number; hi: number; net: Map<number, bigint> }>();

/** multicall in chunks, so a batch of cards stays under the node's eth_call gas cap */
const mc = (up: Up, cs: Call[]) => Promise.all(Array.from({ length: Math.ceil(cs.length / 500) }, (_, i) => cs.slice(i * 500, i * 500 + 500))
  .map((c) => multicall(up, c).catch(() => c.map(() => null)))).then((r) => r.flat());

type Tip = { pool: string; venue: string; token0: string; token1: string; spacing: number; manager?: string; hooks?: string };
// multicall answers: a tuple (getReserves, slot0, getSlot0) or a bigint (liquidity, balanceOf), undefined on failure
type Raw = (readonly bigint[] & bigint) | undefined;
type State = { w: (k: number) => Raw; band?: [number, number]; own?: number | null };

/** Bridge prices: a token's last USD price from its main quote pools, with ≥ $1,000 of ≥ $100 swaps in them in the hour
 *  (the projector's bridge rule, prices.ts mainPools), and its decimals; a pool against a non-quote token (a launch paired
 *  with a tokenised stock) is priced through it */
async function bridgeUsd(via: string[]): Promise<Map<string, { usd: number; dec: number }>> {
  const [bp, bd] = via.length ? await Promise.all([bridgesNow(via),
    rows<{ token: string; decimals: number }>("SELECT token, decimals FROM serve_tokens FINAL WHERE token IN {b:Array(String)}", { b: via }),
  ]) : [new Map<string, { usd: number; hour: number }>(), []];
  const bdec = new Map(bd.map((r) => [r.token, r.decimals]));
  return new Map([...bp].filter(([t, p]) => p.hour >= 1000 && (bdec.get(t) ?? -1) >= 0).map(([t, p]) => [t, { usd: p.usd, dec: bdec.get(t)! }]));
}

/** Pools' state at the tip by pool: one multicall (a curve's balance of `quote`), then for v3/v4 the amounts their
 *  liquidity holds in the band */
async function tipState(up: Up, ps: (Tip & { quote: string })[]): Promise<Map<string, State>> {
  const calls: Call[] = [], slots = new Map<string, number>();
  for (const p of ps) {
    if (slots.has(p.pool)) continue;
    slots.set(p.pool, calls.length);
    if (p.venue === "v2") calls.push({ target: p.pool, abi: V2, fn: "getReserves" });
    else if (p.venue === "curve") { const q = p.quote, ft = flapCurveToken(p.pool), ct = clinkCurveToken(p.pool); // a Flap, hood.fun or Clink curve is an id inside the portal / launchpad, not an address
      calls.push(ct ? { target: CLINK_CURVE, abi: CLINK, fn: "curveOf", args: [ct] }
        : ft && p.manager === HOODFUN_LAUNCHPAD ? { target: HOODFUN_LAUNCHPAD, abi: HOODFUN, fn: "curves", args: [ft] }
        : ft ? { target: FLAP_PORTAL, abi: FLAP, fn: "getTokenV2", args: [ft] }
        : q === NATIVE_ETH || !q ? { target: MULTICALL3, abi: MC3, fn: "getEthBalance", args: [p.pool] } : { target: q, abi: ERC20, fn: "balanceOf", args: [p.pool] }); }
    else if (p.venue === "omm") { const a = isMakerPool(p) ? p.manager : p.pool; // a maker's vault serves all its pairs, so a pair has no depth of its own: it reads what the contract holds, nothing, and is never a token's main pool over a real one
      calls.push({ target: p.token0, abi: ERC20, fn: "balanceOf", args: [a] }, { target: p.token1, abi: ERC20, fn: "balanceOf", args: [a] }); }
    else if (p.venue === "v3") calls.push({ target: p.pool, abi: V3, fn: "slot0" }, { target: p.pool, abi: V3, fn: "liquidity" },
      { target: p.token0, abi: ERC20, fn: "balanceOf", args: [p.pool] }, { target: p.token1, abi: ERC20, fn: "balanceOf", args: [p.pool] });
    else calls.push({ target: V4_STATE_VIEW, abi: SV, fn: "getSlot0", args: [p.pool] }, { target: V4_STATE_VIEW, abi: SV, fn: "getLiquidity", args: [p.pool] });
  }
  const res = await mc(up, calls), own = new Map<string, number | null>();
  for (const p of ps) if (p.venue === "curve" && clinkCurveToken(p.pool) && !own.has(p.pool)) {
    const i = slots.get(p.pool)!, r = res[i] as readonly bigint[] | null;
    own.set(p.pool, r && clinkPrice(r)); res[i] = r ? r[4] : null;
  }
  for (const p of ps) if (p.venue === "curve" && flapCurveToken(p.pool)) { const i = slots.get(p.pool)!, r = res[i] as readonly bigint[] | null; res[i] = r ? r[p.manager === HOODFUN_LAUNCHPAD ? 2 : 1] : null; }
  const at = (pool: string, k: number) => (res[slots.get(pool)! + k] ?? undefined) as Raw;

  // v3/v4: the tick bitmap words around the price, then the liquidityNet of every initialized tick found in the band.
  // Positions change far less often than the price, so a pool's ticks are reused for 2 minutes (or until its tick moves
  // a tenth of the band, or its active liquidity no longer fits them: a position moved in PONS's pools within the 2 minutes
  // read as -$103,038, 2026-12-30; at most every 10 s, some hooks move theirs with every swap); price, tick and active
  // liquidity are read fresh every time. A cold batch of 120 tokens took
  // 84 eth_calls of ~320K calldata words (a spacing-1 pool needs 721 bitmap words), 4.3 s on a busy node (2026-10-31).
  const now = Date.now(), live = ps.filter((p, i) => ps.findIndex((x) => x.pool === p.pool) === i && p.venue !== "v2" && p.spacing > 0 && at(p.pool, 0) && at(p.pool, 1) != null);
  const fresh = (p: Tip) => { const c = ticks.get(p.pool); const tick = Number(at(p.pool, 0)![1]);
    return c && now - c.at < 120_000 && Math.abs(tick - c.tick) < BAND / 10 && (now - c.at < 10_000 || sameLayout(c, tick, at(p.pool, 1)!)) ? c : null; };
  const walks = live.filter((p) => !fresh(p)).map((p) => {
    const tick = Number(at(p.pool, 0)![1]), lo = Math.max(-MAX_TICK, tick - BAND), hi = Math.min(MAX_TICK, tick + BAND);
    const word = (t: number) => Math.floor(t / p.spacing) >> 8, words: number[] = [];
    for (let w = word(lo); w <= word(hi); w++) words.push(w);
    return { p, tick, lo, hi, words, ticks: [] as number[], net: new Map<number, bigint>(), ok: true };
  });
  const v4 = (p: Tip) => p.venue === "v4";
  const bms = await mc(up, walks.flatMap(({ p, words }) => words.map((w): Call =>
    v4(p) ? { target: V4_STATE_VIEW, abi: SV, fn: "getTickBitmap", args: [p.pool, w] } : { target: p.pool, abi: V3, fn: "tickBitmap", args: [w] })));
  let k = 0;
  for (const wk of walks) for (const w of wk.words) {
    const bm = bms[k++] as bigint | null;
    if (bm == null) { wk.ok = false; continue; }
    for (let b = 0; b < 256; b++) if ((bm >> BigInt(b)) & 1n) {
      const t = (w * 256 + b) * wk.p.spacing;
      if (t > wk.lo && t < wk.hi) wk.ticks.push(t);
    }
  }
  const tls = await mc(up, walks.flatMap(({ p, ticks }) => ticks.map((t): Call =>
    v4(p) ? { target: V4_STATE_VIEW, abi: SV, fn: "getTickLiquidity", args: [p.pool, t] } : { target: p.pool, abi: V3, fn: "ticks", args: [t] })));
  k = 0;
  for (const wk of walks) {
    for (const t of wk.ticks) { const r = tls[k++] as readonly bigint[] | null; if (r == null) wk.ok = false; else wk.net.set(t, r[1]); }
    if (wk.ok) ticks.set(wk.p.pool, { at: now, tick: wk.tick, L: at(wk.p.pool, 1)!, lo: wk.lo, hi: wk.hi, net: wk.net });
  }
  if (ticks.size > 20_000) ticks.clear();
  const bands = new Map<string, [number, number]>();
  for (const p of live) {
    const c = fresh(p), tick = Number(at(p.pool, 0)![1]);
    if (c) bands.set(p.pool, band(at(p.pool, 0)![0], tick, at(p.pool, 1)!, c.net, Math.max(c.lo, tick - BAND), Math.min(c.hi, tick + BAND)));
  }

  return new Map(ps.map((p) => [p.pool, { w: (k: number) => at(p.pool, k), band: bands.get(p.pool), own: own.get(p.pool) }]));
}

/** poolState's input from a pool's state at the tip; `last`: its last price (curve, omm) */
const stOf = (venue: string, s: State, last: number | null) => venue === "v2" ? { r0: s.w(0)?.[0], r1: s.w(0)?.[1] }
  : venue === "curve" ? { q: s.w(0) as bigint | undefined, own: s.own, last } : venue === "omm" ? { b0: s.w(0) as bigint | undefined, b1: s.w(1) as bigint | undefined, last }
  : { sqrt: s.w(0)?.[0], L: s.w(1) as bigint | undefined, b0: s.w(2) as bigint | undefined, b1: s.w(3) as bigint | undefined, band: s.band };

/** Why a pool's own price is not a market price; null: nothing found (or its state could not be read). */
export type NotMarket = "no_liquidity" | "never_moves" | null;
/** PURE. Nothing to trade against at the current price: no active liquidity (v3/v4), an empty side (v2). */
export const noLiquidity = (venue: string, s: { r0?: bigint; r1?: bigint; L?: bigint }) => (venue === "v2" ? s.r0 === 0n || s.r1 === 0n : s.L === 0n);
/** PURE. beforeSwapReturnsDelta (bit 3): the hook may fill the whole swap itself, and then the pool's own price stands still. */
export const canFillSwaps = (hooks: string | undefined) => !!hooks && (BigInt(hooks) & 8n) !== 0n;
// Such pools whose price has moved once: they can't become "never_moves", so they are asked about once per process.
const moved = new Set<string>();
/** v4 pools whose hook can fill swaps and whose price no swap has ever moved (2+ swaps stored). All 236 v4 pools with a
 *  frozen price had that bit, and some hold liquidity: 82 of the 110 with 5+ swaps (blocks 146.0-147.5M, 2026-12-27). */
async function frozen(ps: { pool: string; venue: string; hooks?: string }[]): Promise<Set<string>> {
  const ask = [...new Set(ps.filter((p) => p.venue === "v4" && canFillSwaps(p.hooks) && !moved.has(p.pool)).map((p) => p.pool))];
  if (!ask.length) return new Set();
  const rs = await rows<{ pool: string; same: number; n: string }>(`SELECT pool, min(sqrt_price_x96) = max(sqrt_price_x96) AS same, toString(count()) AS n
    FROM kept_swaps WHERE pool IN {p:Array(String)} GROUP BY pool`, { p: ask });
  if (moved.size > 10_000) moved.clear();
  for (const r of rs) if (!r.same) moved.add(r.pool);
  return new Set(rs.filter((r) => r.same && Number(r.n) > 1).map((r) => r.pool));
}
const notMarket = (p: { pool: string; venue: string }, s: State | undefined, still: Set<string>): NotMarket =>
  (s && noLiquidity(p.venue, stOf(p.venue, s, null)) ? "no_liquidity" : still.has(p.pool) ? "never_moves" : null);

type Last = { usd: number; dec: number; cap: number };
/** PURE. A pool whose quote is no quote asset: its side is worth no more than that coin's own pools can pay out. */
export const clip = (m: Mid, cap: number): Mid => (m.quoteUsd == null || m.quoteUsd <= cap ? m
  : { ...m, quoteUsd: cap, liquidityUsd: m.liquidityUsd == null ? null : (m.liquidityUsd * cap) / m.quoteUsd });
/** PURE. A coin's price and what it can be sold for in all, from its own pools against quote assets: the deepest one's price, all of
 *  their quote sides. 0 when nothing is left in them; null when it has none, or one could not be read (`q` null): not known isn't dead. */
export function lastOf(ps: { q: number | null; usd: number | null }[], dec: number): Last | null {
  if (!ps.length || ps.some((p) => p.q == null)) return null;
  const best = ps.reduce((a, b) => (b.q! > a.q! ? b : a));
  return best.q! > 0 && best.usd == null ? null : { usd: best.q! > 0 ? best.usd! : 0, dec, cap: ps.reduce((s, p) => s + p.q!, 0) };
}
type Market = { dec: number; ps: (Tip & { quote: string; pn: number })[] };
const markets = new Map<string, { at: number; m: Market }>(); // which pools: 2 min; what they hold: read every time
/** What coins are worth to somebody who gets paid in them, for depth only: each one's verified pools at the tip, among its 10 against a
 *  quote asset with the most volume ever (with 3, a coin with 90 pools was held to $273K where $318K was right). Not the bridge price: that
 *  needs $1,000 in the hour, which a tokenised stock lacks at night (AMZN, 2026-12-30), a coin whose pools were emptied keeps it until the
 *  hour is over (10 of 81 bridge coins that morning), and a thin one counts in full (a META pool against a meme: $211,500, where the meme's
 *  pools can pay $10,213). `deep`: also through one more coin, its 5 busiest pools against others than `not`, each worth what that coin
 *  can pay out in turn (a meme whose market is a tokenised stock). Asked as [coin, not], answered by `coin not`: `not` is the token whose depth is asked, back into it is no way out.
 *  ponytail: one more coin, not two. */
async function lastUsd(up: Up, asked: (readonly [coin: string, not: string])[], deep = true): Promise<Map<string, Last>> {
  const now = Date.now(), ask = [...new Set(asked.map(([c]) => c))].filter((c) => now - (markets.get(c)?.at ?? 0) > 120_000);
  if (markets.size > 20_000) markets.clear();
  if (ask.length) {
    const [cand, decs] = await Promise.all([rows<{ token: string; pool: string; pn: number; n: number }>(
      `SELECT token, pool, argMaxMerge(close_usd) AS pn, any(quote) IN {q:Array(String)} AS own, row_number() OVER (PARTITION BY token, own ORDER BY sum(volume_usd) DESC) AS n
       FROM agg_candles_1m WHERE token IN {t:Array(String)} GROUP BY token, pool HAVING sum(volume_usd) > 0 QUALIFY n <= if(own, 10, 5) ORDER BY own DESC, n SETTINGS max_threads = 2`, { t: ask, q: Object.keys(QUOTE_DECIMALS) }),
    rows<{ token: string; decimals: number }>("SELECT token, decimals FROM serve_tokens FINAL WHERE token IN {t:Array(String)}", { t: ask })]);
    const P = new Map((cand.length ? await rows<Tip>(`SELECT pool, toString(venue) AS venue, token0, token1, tick_spacing AS spacing, manager, hooks FROM pools FINAL
      PREWHERE pool IN {p:Array(String)} WHERE ok = 1 AND verified = 1`, { p: [...new Set(cand.map((c) => c.pool))].slice(0, 1_700) }) : []).map((p) => [p.pool, p]));
    const dec = new Map(decs.map((d) => [d.token, d.decimals]));
    for (const c of ask) markets.set(c, { at: now, m: { dec: dec.get(c) ?? -1, ps: cand.filter((x) => x.token === c && P.has(x.pool)).map((x) => {
      const p = P.get(x.pool)!; return { ...p, quote: p.token0 === c ? p.token1 : p.token0, pn: Number(x.pn) }; }) } });
  }
  const M = asked.flatMap(([c, not]) => { const m = markets.get(c)?.m, ps = m?.ps.filter((p) => p.quote in QUOTE_DECIMALS || (deep && p.quote !== not)) ?? []; return m && m.dec >= 0 && ps.length ? [[c, not, m.dec, ps] as const] : []; });
  const ps = [...new Map(M.flatMap(([, , , x]) => x).map((p) => [`${p.pool} ${p.quote}`, p])).values()], via = [...new Set(ps.map((p) => p.quote))].filter((q) => !(q in QUOTE_DECIMALS));
  if (!ps.length) return new Map();
  const [eu, tip, still, T] = await Promise.all([eth(), tipState(up, ps), frozen(ps), via.length ? lastUsd(up, via.map((q) => [q, ""] as const), false) : new Map<string, Last>()]);
  return new Map(M.flatMap(([c, not, dec, ps]) => {
    const v = lastOf(ps.flatMap((p) => {
      const l = T.get(`${p.quote} `), own = p.quote in QUOTE_DECIMALS, qUsd = own ? (p.quote === USDG ? 1 : eu) : l?.usd, s = tip.get(p.pool)!;
      if (notMarket(p, s, still)) return own ? [{ q: 0, usd: null }] : [];
      const x = qUsd == null ? null : poolState(p.venue, p.token0 === c, dec, QUOTE_DECIMALS[p.quote] ?? l!.dec, qUsd, stOf(p.venue, s, qUsd ? p.pn / qUsd : null)), y = x && l ? clip(x, l.cap) : x;
      return own || y?.quoteUsd != null ? [{ q: y?.quoteUsd ?? null, usd: y?.price == null ? null : y.price * qUsd! }] : []; // a third coin of unknown worth adds nothing
    }), dec);
    return v ? [[`${c} ${not}`, v] as const] : [];
  }));
}

/** Depth at the tip of `token`'s pools by pool, each from its side (what a seller of it meets): the other token is the
 *  quote, in USD as a quote asset, else (`bridged`) at its own pools' price and no more than they can pay out (lastUsd); only `notMarket` when that has no price. ponytail: a few
 *  hundred pools at most (their quotes travel in the URL), callers cap the list */
export async function depths(up: Up, token: string, ps: Tip[]): Promise<Map<string, Partial<Mid> & { notMarket: NotMarket; bridged: boolean }>> {
  const other = (p: Tip) => (p.token0 === token ? p.token1 : p.token0), via = [...new Set(ps.map(other))].filter((q) => !(q in QUOTE_DECIMALS));
  const [eu, T, [m], last, tip, still] = await Promise.all([eth(), lastUsd(up, via.map((q) => [q, token] as const)),
    rows<{ decimals: number }>("SELECT decimals FROM serve_tokens FINAL WHERE token = {t:String}", { t: token }),
    rows<{ pool: string; pn: number }>(`SELECT pool, argMaxMerge(close_usd) AS pn FROM agg_candles_1m WHERE token = {t:String}
      AND minute >= now() - INTERVAL 14 DAY GROUP BY pool`, { t: token }),
    tipState(up, ps.map((p) => ({ ...p, quote: other(p) }))), frozen(ps)]);
  const L = new Map(last.map((r) => [r.pool, Number(r.pn)])), dt = m && m.decimals >= 0 ? m.decimals : null;
  return new Map(ps.map((p) => {
    const q = other(p), l = T.get(`${q} ${token}`), qUsd = q === USDG ? 1 : q in QUOTE_DECIMALS ? eu : l?.usd ?? null, dq = QUOTE_DECIMALS[q] ?? l?.dec, pn = L.get(p.pool);
    const s = qUsd == null || dq == null ? null : poolState(p.venue, p.token0 === token, dt, dq, qUsd, stOf(p.venue, tip.get(p.pool)!, pn && qUsd ? pn / qUsd : null));
    return [p.pool, { ...(s && l ? clip(s, l.cap) : s), bridged: !!l && s?.quoteUsd != null, notMarket: notMarket(p, tip.get(p.pool), still) }];
  }));
}

// The main pool chosen for a token launched over a day ago (or with no launch row), kept 10 min: choosing reads every
// pool of the token and its all-time candles (NVDA: 82K pools, 776K candle rows; 2.3 CPU-s per 50-token batch, 371 CPU-s
// per 10 min on 2026-11-04). Price, liquidity and volume stay live; only the choice waits. A young token's choice (its
// curve graduating) is made every build. ponytail: cleared wholesale at 10K keys.
const PICK_MS = 600_000, YOUNG_S = 86_400, DRY = 10; // DRY: USD on the quote side
const MIN_VIA = 1_000; // USD a quote coin's own pools must be able to pay out before a card is priced through it: a thinner one's price is anyone's to set
const picked = new Map<string, { at: number; p: Pool }>();
// The same for a day-old token's holdings (locker/burn/launchpad balances, top10): the agg_balances reads were 1.9 CPU-s a
// build (467 CPU-s per 10 min, 2026-11-04 07:31-08:01). Price stays live; market cap and top10 lag up to 10 min.
type Hold = { held: { token: string; holder: string; amt: string }[]; top: { token: string; top: string }[] };
const holds = new Map<string, { at: number } & Hold>();

// top10 leaves out pools and v4 hooks. Read by the batch's tokens, pools cost ~400K of the query's 515K rows for 8
// tokens (bloom filters; 277 CPU-s per 30 min, 2026-11-06 15:20). Instead: each token's top TOP_CANDIDATES holders, then
// those addresses by pools' key, and every hook (31K, 0.15 CPU-s a read) refreshed each minute. Any pool or hook is
// left out now, not only the batch's own: neither is a holder. Same top10 as the old query for all 7,856 tokens cards
// asked for in an hour (with 25 candidates one token, 7 pools among its top 12, summed fewer than 10). ponytail: a token
// with more than 40 pools/hooks among its top 50 holders still sums fewer than 10.
const TOP_CANDIDATES = 50;
let hooks: { at: number; s: Promise<Set<string>> } = { at: 0, s: Promise.resolve(new Set()) };
function hookSet(): Promise<Set<string>> {
  if (Date.now() - hooks.at > 60_000) {
    const s = rows<{ h: string }>("SELECT DISTINCT hooks AS h FROM pools WHERE length(hooks) = 42").then((r) => new Set(r.map((x) => x.h)));
    hooks = { at: Date.now(), s };
    s.catch(() => { if (hooks.s === s) hooks.at = 0; }); // a failed read is retried by the next build
  }
  return hooks.s;
}
/** Sums each token's 10 largest holders that aren't skipped; cs comes ordered by balance, largest first. */
export function topTen(cs: { token: string; holder: string; amt: string }[], skip: (holder: string) => boolean): { token: string; top: string }[] {
  const m = new Map<string, { n: number; s: bigint }>();
  for (const r of cs) {
    if (skip(r.holder)) continue;
    const e = m.get(r.token) ?? { n: 0, s: 0n };
    if (e.n < 10) { e.n++; e.s += BigInt(r.amt); }
    m.set(r.token, e);
  }
  return [...m].map(([token, e]) => ({ token, top: e.s.toString() }));
}

/** The main pool of each token: verified first, then 24 h net volume, then all-time volume. One query used to do it all,
 * but it read all of pools by token (a batch's tokens are in ~900K pools, mostly as the quote) and NET24 again: 19 s, 680
 * MiB for 48 tokens under load (2026-11-05 17:45). The candidates' pools by key instead, ranked here with build's NET24. */
export async function choosePools(choose: string[], cv: [{ token: string; pool: string; v: number }[], { token: string; op: string }[]] | null,
  vols: ({ token: string; pool: string } & Record<string, number>)[]): Promise<Pool[]> {
  if (!cv) return [];
  const [vs, offs] = cv, off = new Map(offs.map((o) => [o.token, o.op]));
  // a launchpad token's only candidate is its own pool (none while op is ''), with no trade yet too
  const c = [...vs.filter((x) => !off.has(x.token) || x.pool === off.get(x.token)),
    ...offs.filter((o) => o.op && !vs.some((x) => x.token === o.token && x.pool === o.op)).map((o) => ({ token: o.token, pool: o.op, v: 0 }))];
  const ps = [...new Set(c.map((x) => x.pool))], P = new Map<string, Omit<Pool, "token" | "v24" | "raw24" | "v" | "official">>();
  // parameters travel in the URL: chunks of 500 pools (~35 KB)
  for (const r of (await Promise.all(Array.from({ length: Math.ceil(ps.length / 500) }, (_, i) => rows<Omit<Pool, "token" | "v24" | "raw24" | "v" | "official">>(
    `SELECT pool, toString(venue) AS venue, verified, token0, token1, toString(created_block) AS created_block, tick_spacing AS spacing, manager, hooks FROM pools FINAL
     PREWHERE pool IN {p:Array(String)} WHERE ok = 1 AND (token0 IN {t:Array(String)} OR token1 IN {t:Array(String)})`, { p: ps.slice(i * 500, i * 500 + 500), t: choose })))).flat()) P.set(r.pool, r);
  const n = new Map(vols.map((x) => [`${x.token} ${x.pool}`, x]));
  const best = new Map<string, Pool>();
  for (const x of c) {
    const p = P.get(x.pool);
    if (!p) continue;
    const nv = n.get(`${x.token} ${x.pool}`);
    const q: Pool = { ...p, token: x.token, v: Number(x.v), v24: Number(nv?.v24 ?? 0), raw24: Number(nv?.raw24 ?? 0), official: off.has(x.token) ? 1 : 0 };
    const b = best.get(x.token);
    if (!b || (q.verified - b.verified || q.v24 - b.v24 || q.v - b.v) > 0) best.set(x.token, q);
  }
  return [...best.values()];
}

/** light: only what marks a position (decimals, supply, the main pool's price and liquidity), the same main-pool choice and
 *  price as a full card: no holders/top10, trade windows, top wallet or launch fields. */
async function build(up: Up, tokens: string[], light = false): Promise<Map<string, Card>> {
  const t = tokens, now = Date.now();
  if (picked.size > 10_000) picked.clear();
  if (holds.size > 10_000) holds.clear();
  // snapshot the cached choices: a concurrent build can clear or delete picked entries while this one awaits
  const cached = new Map(t.flatMap((k) => { const e = picked.get(k); return e && now - e.at < PICK_MS ? [[k, e.p] as const] : []; }));
  const keep = [...cached.keys()], choose = t.filter((k) => !cached.has(k));
  const [meta, launches, cv, trades, vols, eu, [tip], tops] = await Promise.all([
    rows<{ token: string; name: string; symbol: string; decimals: number; supply: string; holders: string; complete: number }>(
      "SELECT token, name, symbol, decimals, toString(total_supply) AS supply, toString(holder_count) AS holders, complete FROM serve_tokens FINAL WHERE token IN {t:Array(String)}", { t }),
    rows<{ token: string; deployer: string; source: string; block: string; time: number; detail: string }>(
      `SELECT token, deployer, source, toString(block) AS block, toUnixTimestamp(time) AS time, detail FROM kept_launches FINAL
       PREWHERE token IN {t:Array(String)} AND kind = 'launch' WHERE sign = 1 ORDER BY block LIMIT 1 BY token`, { t }), // PREWHERE: as in official()
    // the main-pool candidates: every pool the token traded in (its all-time volume), and its launchpad's pool
    !choose.length ? null : Promise.all([
      rows<{ token: string; pool: string; v: number }>(
        "SELECT token, pool, sum(volume_usd) AS v FROM agg_candles_1m WHERE token IN {t:Array(String)} GROUP BY token, pool", { t: choose }),
      official(choose).then((m) => [...m].map(([token, op]) => ({ token, op })))]),
    light ? [] : rows<{ token: string } & Record<string, string>>(
      `SELECT token, ${WINDOWS.map(([h, i]) => `sumIf(sign, side = 'buy' AND time >= now() - ${i}) AS buys${h}, sumIf(sign, side = 'sell' AND time >= now() - ${i}) AS sells${h},
         uniqExactIf(wallet, side = 'buy' AND sign = 1 AND time >= now() - ${i}) AS buyers${h}, uniqExactIf(wallet, side = 'sell' AND sign = 1 AND time >= now() - ${i}) AS sellers${h}`).join(", ")}
       FROM ev_trades WHERE token IN {t:Array(String)} AND time >= now() - INTERVAL 1 DAY GROUP BY token`, { t }),
    // light: NET24 only ranks the pools still to choose (choosePools reads no other token's)
    light && !choose.length ? [] : rows<{ token: string; pool: string } & Record<string, number>>(`SELECT token, pool, nv AS v24, rv AS raw24, nv6 AS v6, rv6 AS raw6, nv1 AS v1, rv1 AS raw1
      FROM (${NET24})`, { t: light ? choose : t }),
    eth(),
    rows<{ b: string; pb: string }>("SELECT maxIf(block, name = 'tip') AS b, maxIf(block, name = 'projector') AS pb FROM ctl_cursors FINAL WHERE name IN ('tip', 'projector')"),
    light ? [] : rows<{ token: string; wallet: string; share: number }>(
      `SELECT token, argMax(wallet, w) AS wallet, max(w) / sum(w) AS share FROM (SELECT token, wallet, sum(usd * sign) AS w FROM ev_trades
       WHERE token IN {t:Array(String)} AND time >= now() - INTERVAL 1 DAY GROUP BY token, wallet) GROUP BY token HAVING sum(w) > 0`, { t }),
  ]);
  const ingested = Number(tip?.b ?? 0), projected = Number(tip?.pb ?? 0);
  const by = <T extends { token: string }>(xs: T[]) => new Map(xs.map((x) => [x.token, x]));
  const M = by(meta), L = by(launches), T = by(trades), W = by(tops);
  const cands = await choosePools(choose, cv, vols);
  for (const p of cands) if (!(now / 1000 - (L.get(p.token)?.time ?? 0) < YOUNG_S)) picked.set(p.token, { at: now, p });
  const P = new Map([...cached, ...cands.map((p) => [p.token, p] as const)]);
  // per token: the sums over its pools; per main pool: its own (the choice may be cached, its volume isn't)
  const V = new Map<string, Record<string, number>>(), VP = new Map<string, Record<string, number>>();
  for (const { token, pool, ...r } of vols) {
    const v = V.get(token) ?? {};
    for (const [k, x] of Object.entries(r)) v[k] = (v[k] ?? 0) + Number(x);
    V.set(token, v);
    if (P.get(token)?.pool === pool) VP.set(token, r);
  }
  const r2 = (x: number | undefined) => Math.round((x ?? 0) * 100) / 100;
  const curve = (tk: string) => { try { const c = JSON.parse(L.get(tk)?.detail ?? "{}").curve; return typeof c === "string" && ADDR.test(c.toLowerCase()) ? c.toLowerCase() : null; } catch { return null; } };
  const curves = t.map(curve).filter((c): c is string => !!c);

  // Holdings that aren't circulating, and top10 without protocol addresses (only for tokens whose history is complete)
  const old = (tk: string) => !(now / 1000 - (L.get(tk)?.time ?? 0) < YOUNG_S);
  const full = light ? [] : t.filter((tk) => M.get(tk)?.complete && !(now - (holds.get(tk)?.at ?? 0) < PICK_MS));
  const kept = light ? [] : t.filter((tk) => M.get(tk)?.complete && !full.includes(tk));
  const special = [DEAD, ...LOCKERS, ...LAUNCHPADS, ...curves];
  // the tokens' own pools and hooks are left out in the query: a quote token like WETH has thousands, and query
  // parameters travel in the URL (a cold batch with WETH in it failed "URI too long")
  const exclude = [...PROTOCOL.keys(), ...curves];
  const [held, top] = full.length ? await Promise.all([
    rows<{ token: string; holder: string; amt: string }>(
      `SELECT token, holder, toString(b) AS amt FROM (SELECT token, holder, sum(balance) AS b FROM agg_balances
       WHERE token IN {t:Array(String)} AND holder IN {s:Array(String)} GROUP BY token, holder HAVING b > 0)`, { t: full, s: special }),
    rows<{ token: string; holder: string; amt: string }>(
      `SELECT token, holder, toString(b) AS amt FROM (SELECT token, holder, sum(balance) AS b FROM agg_balances
         WHERE token IN {t:Array(String)} GROUP BY token, holder HAVING b > 0) WHERE holder NOT IN {x:Array(String)} AND holder != token
       ORDER BY b DESC LIMIT ${TOP_CANDIDATES} BY token`, { t: full, x: exclude }).then(async (cs) => {
      const hs = await hookSet(), c = [...new Set(cs.map((r) => r.holder))].filter((h) => !hs.has(h));
      const ps = (await Promise.all(Array.from({ length: Math.ceil(c.length / 500) }, (_, i) => rows<{ pool: string }>(
        "SELECT DISTINCT pool FROM pools PREWHERE pool IN {c:Array(String)}", { c: c.slice(i * 500, i * 500 + 500) })))).flat();
      const pools = new Set(ps.map((p) => p.pool));
      return topTen(cs, (h) => hs.has(h) || pools.has(h));
    }),
  ]) : [[], []];
  for (const tk of full) if (old(tk)) holds.set(tk, { at: now, held: held.filter((r) => r.token === tk), top: top.filter((r) => r.token === tk) });
  for (const tk of kept) { const k = holds.get(tk)!; held.push(...k.held); top.push(...k.top); }

  const other = (p: Pool) => (p.token0 === p.token ? p.token1 : p.token0);
  const paired = [...P.values()].filter((p) => !sides(p.token0, p.token1)), B = await bridgeUsd([...new Set(paired.map(other))]);
  // a quote coin without $1,000 of trades in the hour: what its own pools pay now and no more than they can pay out, as
  // /v1/tokens/{t}/pools values it. Without this the card had no main pool and no price at all (2027-01-02: 16 of 1,258
  // coins traded that day, e.g. Agrippa with $21K in its pool and 139 swaps).
  const own = await lastUsd(up, paired.filter((p) => !B.has(other(p))).map((p) => [other(p), p.token] as const));
  const viaOf = (p: Pool): { usd: number; dec: number; cap?: number } | undefined => {
    const l = own.get(`${other(p)} ${p.token}`);
    return B.get(other(p)) ?? (l && l.usd > 0 && l.cap >= MIN_VIA ? l : undefined);
  };
  const sideOf = (p: Pool) => sides(p.token0, p.token1) ?? (viaOf(p) ? { token: p.token, quote: other(p), tokenIs0: p.token0 === p.token } : null);

  const [state, still, ago] = await Promise.all([tipState(up, [...P.values()].map((p) => ({ ...p, quote: other(p) }))), frozen([...P.values()]), P.size ? rows<{ token: string; pool: string; pn: number; p1: number; p6: number; p24: number }>(
    `SELECT token, pool, argMaxMerge(close_usd) AS pn, argMaxMergeIf(close_usd, minute < now() - INTERVAL 1 HOUR) AS p1, argMaxMergeIf(close_usd, minute < now() - INTERVAL 6 HOUR) AS p6,
       argMaxMergeIf(close_usd, minute < now() - INTERVAL 1 DAY) AS p24 FROM agg_candles_1m
     WHERE token IN {t:Array(String)} AND pool IN {p:Array(String)} AND minute >= now() - INTERVAL 14 DAY GROUP BY token, pool`,
    { t: [...P.keys()], p: [...P.values()].map((p) => p.pool) }) : []]);
  const AGO = new Map(ago.filter((r) => P.get(r.token)?.pool === r.pool).map((r) => [r.token, r]));

  const out = new Map<string, Card>();
  for (const tk of t) {
    const m = M.get(tk);
    if (!m) continue;
    const supply = BigInt(m.supply), complete = m.complete === 1, dec = m.decimals >= 0 ? m.decimals : null;
    const h = new Map(held.filter((r) => r.token === tk).map((r) => [r.holder, BigInt(r.amt)]));
    const locked = sum(LOCKERS.map((a) => h.get(a) ?? 0n)), burned = h.get(DEAD) ?? 0n;
    const pad = sum([...LAUNCHPADS, ...(curve(tk) ? [curve(tk)!] : [])].map((a) => h.get(a) ?? 0n));
    const top10 = top.find((r) => r.token === tk);
    let main: Card | null = null;
    const p = P.get(tk), sd = p && sideOf(p);
    if (p && sd && sd.token === tk) {
      const b = sd.quote in QUOTE_DECIMALS ? undefined : viaOf(p), qUsd = sd.quote === USDG ? 1 : b ? b.usd : eu, pn = AGO.get(tk)?.pn;
      const st = poolState(p.venue, sd.tokenIs0, dec, QUOTE_DECIMALS[sd.quote] ?? b!.dec, qUsd, stOf(p.venue, state.get(p.pool)!, pn && qUsd ? pn / qUsd : null));
      const ms = st && b?.cap != null ? clip(st, b.cap) : st;
      main = {
        pool: p.pool, venue: p.venue, quote: sd.quote, quote_via: b ? sd.quote : null, verified: p.verified === 1, official: p.official === 1, created_block: Number(p.created_block) || null,
        price: ms?.price ?? null, price_usd: ms?.price != null && qUsd != null ? ms.price * qUsd : null,
        liquidity_usd: ms?.liquidityUsd ?? null, liquidity_quote_usd: ms?.quoteUsd ?? null, liquidity_kind: ms?.kind ?? null,
        not_market_price: notMarket(p, state.get(p.pool), still),
        ...(p.venue === "v3" ? { liquidity_balances_usd: ms?.balancesUsd ?? null } : {}),
        ...(light ? {} : { volume_24h_usd: r2(VP.get(tk)?.v24), volume_24h_raw_usd: r2(VP.get(tk)?.raw24) }),
      };
    }
    const lc = L.get(tk), tr = T.get(tk), pu = (main?.price_usd as number | null) ?? null;
    const usdOf = (raw: bigint) => (pu == null || dec == null ? null : Math.round(Number(raw) / 10 ** dec * pu * 100) / 100);
    if (light) { out.set(tk, { token: tk, decimals: dec, total_supply: m.supply, fdv_usd: usdOf(supply), main_pool: main, block: ingested, price_block: projected }); continue; }
    out.set(tk, {
      token: tk, name: m.name, symbol: m.symbol, decimals: dec, total_supply: m.supply, complete,
      circulating_supply: complete ? (supply - burned - locked - pad).toString() : null,
      fdv_usd: usdOf(supply), market_cap_usd: complete ? usdOf(supply - burned - locked - pad) : null,
      locked_supply: complete ? locked.toString() : null, burned_supply: complete ? burned.toString() : null,
      holder_count: complete ? Number(m.holders) : null,
      top10: complete ? { amount: (top10 ? BigInt(top10.top) : 0n).toString(), pct: pct(top10 ? BigInt(top10.top) : 0n, supply) } : null,
      creator: lc?.deployer || null, launchpad: lc?.source ?? null, launch_block: lc ? Number(lc.block) : null, launch_time: lc?.time ?? null,
      main_pool: main,
      ...Object.fromEntries(WINDOWS.map(([h]) => [`h${h}`, {
        volume_usd: r2(V.get(tk)?.[`v${h}`]), volume_raw_usd: r2(V.get(tk)?.[`raw${h}`]), buys: Number(tr?.[`buys${h}`] ?? 0), sells: Number(tr?.[`sells${h}`] ?? 0),
        buyers: Number(tr?.[`buyers${h}`] ?? 0), sellers: Number(tr?.[`sellers${h}`] ?? 0),
        ...(h === "24" ? { top_wallet: W.get(tk) ? { wallet: W.get(tk)!.wallet, share: Math.round(W.get(tk)!.share * 10_000) / 10_000 } : null } : {}),
      }])),
      // the main pool's price at the tip against its last 1-minute close before then; null with no trade before then
      price_change_pct: Object.fromEntries((["1", "6", "24"] as const).map((h) => {
        const was = AGO.get(tk)?.[`p${h}`], now = (main?.price_usd as number | null) ?? null;
        return [`h${h}`, was && now != null ? Math.round((now / was - 1) * 1e6) / 1e4 : null];
      })),
      block: ingested, price_block: projected,
    });
  }
  // a kept choice that went dry (its LP pulled: no price, or under DRY on the quote side) is made again in this build,
  // so an older token doesn't mark off a dead pool for 10 min; a token whose every pool is that thin chooses every build
  const dry = keep.filter((k) => { const m = out.get(k)?.main_pool as Card | null | undefined;
    return m != null && (m.price_usd == null || ((m.liquidity_quote_usd as number | null) ?? 0) < DRY); });
  if (dry.length) {
    for (const k of dry) picked.delete(k);
    for (const [k, c] of await build(up, dry, light)) out.set(k, c);
  }
  return out;
}

// A card for 60 s; concurrent callers of one token share one computation. ponytail: cleared wholesale at 10K keys.
// One without a priced main pool for 3 s only (2026-12-02): a new pool's first card was asked in its first seconds and
// the unpriced answer stood for a minute (its first price reached a client 62-69 s after the pool, against 33 s before).
const memo = new Map<string, { at: number; ms: number; p: Promise<Card | null> }>();
/** PURE. How long a built card stays memoized. */
export const memoMs = (c: Card | null) => ((c?.main_pool as Card | null | undefined)?.price_usd == null ? 3_000 : 60_000);
const fresh = (k: string) => { const m = memo.get(k); return m && Date.now() - m.at < m.ms; };
/** Cards of lowercase token addresses; null for a token never seen. */
export async function cards(up: Up, tokens: string[]): Promise<Map<string, Card | null>> {
  if (memo.size > 10_000) memo.clear(); // before `need`: clearing after it dropped the fresh ones ("reading 'p'", 2026-11-03)
  const need = tokens.filter((k) => !fresh(k));
  if (need.length) {
    const all = build(up, need);
    for (const k of need) {
      const p = all.then((m) => m.get(k) ?? null), e = { at: Date.now(), ms: 60_000, p };
      memo.set(k, e);
      p.then((c) => { e.ms = memoMs(c); }, () => {});
      p.catch(() => memo.delete(k));
    }
  }
  return new Map(await Promise.all(tokens.map(async (k) => [k, await memo.get(k)!.p] as const)));
}

const LIGHT = ["token", "decimals", "total_supply", "fdv_usd", "main_pool", "block", "price_block"];
/** Light cards (build's `light`): a full card still in the memo answers in its light shape, so a token marks the same
 *  whichever read answered; the rest are built light and not memoized (they'd pass for full cards). */
export async function lightCards(up: Up, tokens: string[]): Promise<Map<string, Card | null>> {
  const F = new Map(tokens.flatMap((k) => (fresh(k) ? [[k, memo.get(k)!.p] as const] : [])));
  const need = tokens.filter((k) => !F.has(k));
  const built = need.length ? await build(up, need, true) : new Map<string, Card>();
  return new Map(await Promise.all(tokens.map(async (k) => {
    const f = F.get(k), c = f ? await f.catch(() => null) : built.get(k) ?? null;
    if (!c || !f) return [k, c] as const;
    const { volume_24h_usd: _v, volume_24h_raw_usd: _r, ...main } = (c.main_pool ?? {}) as Card;
    return [k, Object.fromEntries(LIGHT.map((f) => [f, f === "main_pool" ? (c.main_pool ? main : null) : c[f]]))] as const;
  })));
}
