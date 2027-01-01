// Swap → price (migrations/004_prices.sql). v3/v4 price is the pool's price AFTER the swap (sqrtPriceX96);
// v2, Pons curves and Metric OMM pools have no price word, so it is the swap's execution price (v2: fee included; a Pons
// curve: fees excluded). A Flap curve's is the curve's price after the trade, as v3's.
// A pool of two non-quote tokens (a launch paired with a tokenised stock) is priced through a bridge, never more than two
// hops: the side with its own price against WETH/ETH/USDG in the range is the quote (both: the one with more such volume),
// at the median of its ≥ $100 swaps in verified quote pools in the range, else its last such price in the BRIDGE_BLOCKS
// before (a day: a thinly traded stock token is still priced through its own pool, the app's rule since 2026-11-02;
// verified pools and ≥ $100 swaps keep decoys out, and so does mainPools: a side pool never sets it). A swap left
// without a price still gives the projector its token legs (unpricedLegs), so the trade exists with an unknown worth.
import { insert, inSpan, rows, span } from "../ch.ts";
import { FLAP_CURVE_BEACON, NATIVE_ETH, UNIV4_POOL_MANAGER, USDG, WETH, flapCurveToken, isMakerPool } from "../chain/constants.ts";

// A swap that drains a v3/v4 range leaves the pool at its tick limit (±887,272; BOOMER/USDG 2026-11-01: 3.4e50 USD, and a
// bridge took it: two token/token pools got trades worth up to 4e57). Past ±800,000 (a raw price beyond 1e34 either way)
// the price is what a swap of ≥ $1 paid; a smaller one is dust, what it "paid" is rounding, and it gets no price.
// Measured 2026-11-02, 4.4M v3/v4 quote-pool swaps in 14 days: 337 past it (184 of ≥ $1, 210 tokens), 9 in 600K–800K.
// What a swap paid isn't the price everywhere: some v4 hook pools move other amounts (a $450 swap "paid" 150× under).
const LIMIT_TICK = 800_000;
// Any swap under $0.01 is dust and sets no price (it stays a trade, unpriced): MHD got $11.19M a token from a v2 swap of
// $0.00016 (2026-11-02 15:37). Measured over 3 days: under $0.01 is 1.7% of priced swaps (68K), 5–6% of them more than
// 100× off the token's median, against 0.12% at $1 and up. Not applied while a quote's USD price is unknown.
const DUST_USD = 0.01;

export const QUOTE_DECIMALS: Record<string, number> = { [USDG]: 6, [WETH]: 18, [NATIVE_ETH]: 18 };
const isEth = (a: string) => a === WETH || a === NATIVE_ETH;

/** A bridge quote for a range: its decimals, USD price and USD volume against a quote asset. */
export type Bridge = { dec: number; usd: number; vol: number };
const BRIDGE_BLOCKS = 830_000; // ~a day of chain

/** The pool's token and quote side. An ETH/USDG pool prices ETH in USDG; WETH/ETH pools: null; token/token pools: the
 *  bridge side is the quote (both bridges: the one with more volume), null without one. */
export function sides(t0: string, t1: string, bridges?: Map<string, Bridge>): { token: string; quote: string; tokenIs0: boolean } | null {
  const q0 = t0 in QUOTE_DECIMALS, q1 = t1 in QUOTE_DECIMALS;
  if (q0 && q1) {
    if (t1 === USDG && isEth(t0)) return { token: t0, quote: t1, tokenIs0: true };
    if (t0 === USDG && isEth(t1)) return { token: t1, quote: t0, tokenIs0: false };
    return null;
  }
  if (q1) return { token: t0, quote: t1, tokenIs0: true };
  if (q0) return { token: t1, quote: t0, tokenIs0: false };
  const b0 = bridges?.get(t0), b1 = bridges?.get(t1);
  if (b0 && (!b1 || b0.vol >= b1.vol)) return { token: t1, quote: t0, tokenIs0: false };
  if (b1) return { token: t0, quote: t1, tokenIs0: true };
  return null;
}

export type Swap = { venue: "v2" | "v3" | "v4" | "curve" | "omm"; pool: string; a0: string; a1: string; sqrt: string; token0: string; token1: string };

/** PURE. Trader-side deltas (+ = received), price in quote per token (human units), quote amount. null when
 *  the pool isn't against a quote asset, the token's decimals are unknown, or the swap moved no token. */
export function priceSwap(s: Swap, tokenDecimals: number | undefined, ethUsd: number | null, bridges?: Map<string, Bridge>) {
  const side = sides(s.token0, s.token1, bridges);
  if (!side || tokenDecimals === undefined || tokenDecimals < 0) return null;
  // Emitted amounts are pool-side on v2/v3 and trader-side on v4 (measured, see the migration).
  const flip = (a: string) => (s.venue === "v4" ? BigInt(a) : -BigInt(a));
  const d0 = flip(s.a0), d1 = flip(s.a1);
  const tokenDelta = side.tokenIs0 ? d0 : d1, quoteDelta = side.tokenIs0 ? d1 : d0;
  if (tokenDelta === 0n) return null;
  const b = bridges?.get(side.quote), dq = QUOTE_DECIMALS[side.quote] ?? b!.dec;
  let raw: number, limit = false;
  const sqrt = Number(BigInt(s.sqrt));
  if (s.venue !== "v2" && sqrt > 0) {
    const r = sqrt / 2 ** 96;
    raw = side.tokenIs0 ? r * r : 1 / (r * r);
    limit = Math.abs(Math.log(r * r) / Math.log(1.0001)) > LIMIT_TICK;
  } else raw = Math.abs(Number(quoteDelta) / Number(tokenDelta));
  const quoteAmount = Math.abs(Number(quoteDelta)) / 10 ** dq;
  const toUsd = side.quote === USDG ? 1 : b ? b.usd : ethUsd ?? 0;
  // (a curve's price word is the curve's own state, whatever the trade's size: 63% of Flap's trades are a launch buy
  // under a cent, 4,561 of 7,275 in 14 days, 2026-11-29, and each still tells the token's price)
  const word = s.venue === "curve" && sqrt > 0;
  if (toUsd > 0 && quoteAmount * toUsd < DUST_USD && !word) return null;
  if (limit) {
    if (quoteAmount * toUsd < 1) return null;
    raw = Math.abs(Number(quoteDelta) / Number(tokenDelta));
  }
  // Flap's price word (swaplog.ts) is over 18 quote decimals whatever the quote has; hood.fun's, Bags' and Clink's are raw ratios
  // (hood.fun shares Flap's id shape, and its quote is native ETH: 18 either way)
  const price = raw * 10 ** (tokenDecimals - (word && !limit && flapCurveToken(s.pool) ? 18 : dq));
  return { ...side, tokenDelta, quoteDelta, price, quoteAmount, priceUsd: price * toUsd, usd: quoteAmount * toUsd };
}

type Tx = { tx_hash: string };
/** PURE. The swaps whose money never moved: in their tx, the Transfers of a quote asset (a token/token pool: of either
 *  token) into and out of the pool cover less than half of what its swaps claim. A contract that only emitted Swap logs,
 *  naming WETH and SENTRY as its tokens, gave SENTRY $678,624 of 24 h volume in 149 swaps (2026-12-24). Its factory() was
 *  a wallet, but a fake factory would vouch for such a pool, so pools.verified can't tell; and real forks are unverified
 *  too ($634K a day). Half, not all: a tx can net part of it. Over 2 h, ~41K v2/v3 txs: only that pool was short, and Flap
 *  curves, which take native ETH: exempt when verified (by their token's launch tx, pools.ts flapCurves).
 *  A maker's coins sit in a vault of its own, which its log does not name: some account of the tx, no pool we know, must have
 *  kept or given the coin the way the log says, half of it at least, and moved the other side. A router nets to nothing and the
 *  trader the other way, so a log that only repeats another pool's swap has no such account. */
export function unpaid<S extends Swap & Tx & { verified: number; factory: string }>(swaps: S[], transfers: (Tx & { token: string; f: string; t: string; amt: string })[]): Set<S> {
  const moved = new Map<string, number>(), claimed = new Map<string, number>();
  const add = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);
  for (const t of transfers) for (const p of new Set([t.f, t.t])) add(moved, `${t.tx_hash}:${p}:${t.token}`, Number(t.amt));
  const legs = (s: S) => {
    const all = [[s.token0, s.a0], [s.token1, s.a1]] as const, q = all.filter(([t]) => t in QUOTE_DECIMALS);
    return (q.length ? q : all).map(([t, a]) => [`${s.tx_hash}:${s.pool}:${t}`, Math.abs(Number(a))] as const);
  };
  const makers = swaps.filter(isMakerPool), txs = new Set(makers.map((s) => s.tx_hash)), net = new Map<string, number>(), who = new Map<string, Set<string>>();
  const pools = new Set([UNIV4_POOL_MANAGER, ...swaps.map((s) => s.pool)]), want = new Map<string, [number, number]>();
  for (const t of transfers) if (txs.has(t.tx_hash)) for (const [p, n] of [[t.t, Number(t.amt)], [t.f, -Number(t.amt)]] as const) {
    add(net, `${t.tx_hash}:${p}:${t.token}`, n); (who.get(t.tx_hash) ?? who.set(t.tx_hash, new Set()).get(t.tx_hash)!).add(p);
  }
  const key = (s: S) => `${s.tx_hash}:${s.pool}`;
  for (const s of makers) { const w = want.get(key(s)) ?? [0, 0]; want.set(key(s), [w[0] + Number(s.a0), w[1] + Number(s.a1)]); }
  const vaulted = (s: S) => {
    const [n0, n1] = want.get(key(s))!, [coin, n, other, m] = s.token0 in QUOTE_DECIMALS ? [s.token1, n1, s.token0, n0] : [s.token0, n0, s.token1, n1];
    return [...(who.get(s.tx_hash) ?? [])].some((p) => !pools.has(p) && (net.get(`${s.tx_hash}:${p}:${coin}`) ?? 0) * Math.sign(n) >= Math.abs(n) / 2
      && (moved.get(`${s.tx_hash}:${p}:${other}`) ?? 0) >= Math.abs(m) / 2);
  };
  const check = swaps.filter((s) => PAID_VENUES.includes(s.venue) && !isMakerPool(s) && !(s.factory === FLAP_CURVE_BEACON && s.verified));
  for (const s of check) for (const [k, n] of legs(s)) add(claimed, k, n);
  return new Set([...check.filter((s) => legs(s).some(([k]) => (moved.get(k) ?? 0) < claimed.get(k)! / 2)), ...makers.filter((s) => !vaulted(s))]);
}
const PAID_VENUES = ["v2", "v3", "omm"]; // v4 and curves: only their own manager's / launchpad's logs are decoded

/** A swap's token side for the trades: usd null when it has no price. */
/** sender: who called the swap, where tradesOfTx needs it (a tx that swaps a token both ways). second: bothLegs made it of the quote coin. */
export type Leg = { log_index: number; token: string; quote: string; token_delta: string; usd: number | null; quote_amount: number; sender?: string; second?: true };

/** A leg without a price, with its tx. */
export type Unpriced = Leg & { tx_hash: string; block: string };

/** PURE. The legs of a swap that priceSwap left without a price: each side that isn't a quote asset, trader-side delta,
 *  no worth. A WETH/ETH pool (both sides quote assets) has none. */
export function unpricedLegs(s: Swap & { log_index: number }): Leg[] {
  const flip = (a: string) => (s.venue === "v4" ? BigInt(a) : -BigInt(a));
  return ([[s.token0, s.a0, s.token1], [s.token1, s.a1, s.token0]] as const)
    .filter(([t, a]) => !(t in QUOTE_DECIMALS) && flip(a) !== 0n)
    .map(([t, a, other]) => ({ log_index: s.log_index, token: t, quote: other, token_delta: flip(a).toString(), usd: null, quote_amount: 0 }));
}

/** The legs of the swaps in (from, to] that have no row in ev_prices: what derivePrices hands the projector, for a later rerun (tradesIn). */
export async function unpricedIn(from: number, to: number): Promise<Unpriced[]> {
  const inR = `block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()}`;
  return (await rows<Swap & { block: string; log_index: number; tx_hash: string }>(
    `SELECT toString(s.block) AS block, s.log_index AS log_index, s.tx_hash AS tx_hash, s.venue AS venue, s.pool AS pool, toString(s.amount0) AS a0, toString(s.amount1) AS a1, p.token0 AS token0, p.token1 AS token1
     FROM (SELECT * FROM ev_swaps WHERE ${inR} AND sign = 1 AND (block, log_index) NOT IN (SELECT block, log_index FROM ev_prices WHERE ${inR} AND sign = 1)) AS s
     INNER JOIN (SELECT pool, token0, token1 FROM pools FINAL WHERE pool IN (SELECT pool FROM ev_swaps WHERE ${inR}) AND ok = 1) AS p ON p.pool = s.pool`,
    { from, to, ...await span(from, to) })).flatMap((s) => unpricedLegs(s).map((l) => ({ ...l, tx_hash: s.tx_hash, block: s.block })));
}

/** PURE. A priced swap of two coins as both coins' legs: it is kept as one coin's price with the other as the quote, and a wallet
 *  that gave or took the quote coin traded it too (3,512 trades worth $548K in a day had no row for it, 2027-01-01). */
export function bothLegs<L extends Leg & { quote_delta: string }>(l: L): L[] {
  return l.quote in QUOTE_DECIMALS || BigInt(l.quote_delta) === 0n ? [l]
    : [l, { ...l, token: l.quote, quote: l.token, token_delta: l.quote_delta, quote_delta: l.token_delta, quote_amount: 0, second: true as const }];
}

let ethUsd: number | null = null;

/** A backfill's subset (src/tools/venue-backfill.ts): one venue's swaps, or those of the given pools; tag names its dedup tokens. */
export type Only = { tag: string; venue?: "curve" | "omm"; pools?: string[] };
export const onlySql = (o?: Only) => (!o ? "" : o.venue ? `AND venue = '${o.venue}'` : "AND pool IN {only_pools:Array(String)}");

/** Price every swap in (from, to] whose pool is resolved; returns rows written. only: just that subset, priced at the
 *  ETH/USD the range already holds (its other swaps are priced already), and never a swap that has its price: a subset
 *  run again (pools resolved since, under another tag) adds what is missing. unpriced: gets the legs of the swaps left
 *  without a price, with their tx (deriveTrades takes them). */
export async function derivePrices(from: number, to: number, only?: Only, unpriced?: Unpriced[]): Promise<number> {
  if (only) {
    const [r] = await rows<{ p: number }>("SELECT eth_usd AS p FROM ev_prices WHERE block <= {to:UInt64} AND block > {from:UInt64} - 20000 AND eth_usd > 0 ORDER BY block DESC LIMIT 1", { from, to });
    return priceRange(from, to, only, Number(r?.p ?? 0) || null);
  }
  if (ethUsd === null) {
    ethUsd = Number((await rows<{ p: number }>(
      `SELECT price AS p FROM ev_prices WHERE token IN ({w:String}, {n:String}) AND quote = {u:String} AND verified = 1 ORDER BY block DESC, log_index DESC LIMIT 1`,
      { w: WETH, n: NATIVE_ETH, u: USDG },
    ))[0]?.p ?? 0) || null;
  }
  return priceRange(from, to, undefined, null, unpriced);
}

async function priceRange(from: number, to: number, o: Only | undefined, fixedEthUsd: number | null, unpriced?: Unpriced[]): Promise<number> {
  const only = onlySql(o);
  const swaps = await rows<Swap & { block: string; tx_index: number; log_index: number; tx_hash: string; time: string; pool: string; tx_from: string; verified: number; factory: string }>(
    `SELECT s.block, s.tx_index, s.log_index, s.tx_hash, s.time, s.venue, s.pool, toString(s.amount0) AS a0, toString(s.amount1) AS a1,
       toString(s.sqrt_price_x96) AS sqrt, s.tx_from, p.token0, p.token1, p.verified, p.factory
     FROM ev_swaps AS s INNER JOIN (SELECT pool, token0, token1, verified, factory FROM pools FINAL
       -- WHERE, not PREWHERE: a subquery set in PREWHERE is not used to pick granules by the key, so pools was read
       -- whole every round to find ~15 pools (2.74M rows, 193 ms of CPU; 92K and 43 ms this way, 2026-11-28). A list
       -- of values in PREWHERE does pick by key; the key filter still runs before FINAL's merge.
       WHERE pool IN (SELECT pool FROM ev_swaps WHERE block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()} ${only}) AND ok = 1) AS p USING pool
     WHERE s.block > {from:UInt64} AND s.block <= {to:UInt64} AND ${inSpan("s.time")} AND s.sign = 1 ${only.replace("venue", "s.venue")}
       ${o ? `AND (s.block, s.log_index) NOT IN (SELECT block, log_index FROM ev_prices WHERE block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()})` : ""}
     ORDER BY s.block, s.log_index`,
    { from, to, ...await span(from, to), ...(o ? { only_pools: o.pools ?? [] } : {}) },
  );
  const tokens = [...new Set(swaps.flatMap((s) => [s.token0, s.token1]))].filter((t) => !(t in QUOTE_DECIMALS));
  const decimals = new Map((await rows<{ token: string; decimals: number }>(
    "SELECT token, decimals FROM serve_tokens FINAL WHERE token IN {t:Array(String)}", { t: tokens },
  )).map((r) => [r.token, r.decimals]));
  for (const [q, d] of Object.entries(QUOTE_DECIMALS)) decimals.set(q, d);

  const hollow = unpaid(swaps, await rows<Tx & { token: string; f: string; t: string; amt: string }>(
    `SELECT tx_hash, token, \`from\` AS f, \`to\` AS t, toString(amount) AS amt FROM ev_transfers
     WHERE token IN {t:Array(String)} AND block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()} AND sign = 1 AND standard = 'erc20'
       AND tx_hash IN (SELECT tx_hash FROM ev_swaps WHERE block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()} AND venue IN {v:Array(String)} ${only})`,
    { from, to, ...await span(from, to), ...(o ? { only_pools: o.pools ?? [] } : {}), v: PAID_VENUES, t: [USDG, WETH, ...tokens] }));
  const real = swaps.filter((s) => !hollow.has(s));

  // ETH/USD for this range: median of ETH/USDG swaps worth ≥ $100 in verified pools (one decoy can't move it).
  const ethPrices = real.filter((s) => s.verified)
    .map((s) => priceSwap(s, decimals.get(sides(s.token0, s.token1)?.token ?? ""), 1))
    .filter((p) => p && isEth(p.token) && p.quote === USDG && p.quoteAmount >= 100).map((p) => p!.price).sort((a, b) => a - b);
  if (fixedEthUsd != null) ethUsd = fixedEthUsd; // ponytail: the backfill sets the module's ETH/USD; the live projector's next range resets it
  else if (ethPrices.length) ethUsd = ethPrices[Math.floor(ethPrices.length / 2)];

  const bridges = await bridgesOf(from, to, real, decimals);
  const out = [];
  for (const s of swaps) {
    const p = hollow.has(s) ? null : priceSwap(s, decimals.get(sides(s.token0, s.token1, bridges)?.token ?? ""), ethUsd, bridges);
    if (!p) { for (const l of unpricedLegs(s)) unpriced?.push({ ...l, tx_hash: s.tx_hash, block: s.block }); continue; }
    out.push({
      block: s.block, tx_index: s.tx_index, log_index: s.log_index, tx_hash: s.tx_hash, time: s.time, pool: s.pool, venue: s.venue,
      token: p.token, quote: p.quote, token_delta: p.tokenDelta.toString(), quote_delta: p.quoteDelta.toString(),
      quote_amount: p.quoteAmount, usd: p.usd, price: p.price, price_usd: p.priceUsd, eth_usd: ethUsd ?? 0,
      tx_from: s.tx_from, verified: s.verified, sign: 1,
    });
  }
  await insert("ev_prices", out, `${o ? o.tag + "-" : ""}prices:${from}-${to}`);
  return out.length;
}

/** A bridge token's quote pool: its ≥ $100 swaps (decayed over BRIDGE_BLOCKS), the last one's USD price and block. */
export type BridgePool = { n: number; usd: number; block: number };
const weight = (p: BridgePool, at: number) => p.n * Math.exp((p.block - at) / BRIDGE_BLOCKS);

/** PURE. The pools that may price a bridge token at block `at`: traded within BRIDGE_BLOCKS, with at least a tenth of the
 *  busiest one's swaps. One $100 swap in a 5%-fee side pool set SBUX at $262 for 3 minutes against $107 in its real pool
 *  (2026-12-12), and every token quoted in it with it. Replayed over 14 days (1.71M bridged prices, each against the
 *  swaps after it): no SBUX error left of 203; only the busiest pool, or a median of the last swaps, did worse on moving
 *  tokens (a stale price). */
export function mainPools<K>(pools: Map<K, BridgePool>, at: number): Map<K, BridgePool> {
  const live = [...pools].filter(([, p]) => p.block > at - BRIDGE_BLOCKS), top = Math.max(...live.map(([, p]) => weight(p, at)));
  return new Map(live.filter(([, p]) => weight(p, at) >= top / 10));
}

/** The quote pools (≥ $100 swaps, verified) and the volume since start of every token that had to be a bridge, so a
 *  bridge's day lookback reads ev_prices once per token per process, not every tick.
 *  ponytail: never pruned (332 tokens in 14 days); prune by block if the process grows. */
const known = new Map<string, { vol: number; pools: Map<string, BridgePool> }>();

/** The bridges for a range's token/token pools: either side priced against a quote asset in the range (verified pools,
 *  swaps ≥ $100, median), else its last such price in the BRIDGE_BLOCKS before it; from its main pools only. */
async function bridgesOf(from: number, to: number, swaps: (Swap & { block: string; verified: number })[], decimals: Map<string, number>): Promise<Map<string, Bridge>> {
  const here = new Map<string, { pool: string; block: number; priceUsd: number; usd: number }[]>();
  for (const s of swaps) {
    if (!s.verified) continue;
    const p = priceSwap(s, decimals.get(sides(s.token0, s.token1)?.token ?? ""), ethUsd);
    if (!p || p.usd < 100) continue;
    (here.get(p.token) ?? here.set(p.token, []).get(p.token)!).push({ pool: s.pool, block: Number(s.block), priceUsd: p.priceUsd, usd: p.usd });
  }
  const need = [...new Set(swaps.filter((s) => !(s.token0 in QUOTE_DECIMALS) && !(s.token1 in QUOTE_DECIMALS)).flatMap((s) => [s.token0, s.token1]))]
    .filter((t) => (decimals.get(t) ?? -1) >= 0);
  const cold = need.filter((t) => !known.has(t));
  for (let i = 0; i < cold.length; i += 300) { // query parameters travel in the URL
    const ts = cold.slice(i, i + 300), got = await rows<{ token: string; pool: string; pu: number; vu: number; n: string; b: string }>(
      `SELECT token, pool, argMax(price_usd, (block, log_index)) AS pu, sum(usd) AS vu, count() AS n, max(block) AS b FROM ev_prices
       WHERE token IN {t:Array(String)} AND quote IN ({w:String}, {n:String}, {u:String}) AND verified = 1 AND usd >= 100 AND sign = 1
         AND block > {lo:UInt64} AND block <= {from:UInt64} GROUP BY token, pool`,
      { t: ts, w: WETH, n: NATIVE_ETH, u: USDG, lo: Math.max(0, from - BRIDGE_BLOCKS), from });
    for (const t of ts) known.set(t, { vol: 0, pools: new Map() });
    for (const r of got) { const k = known.get(r.token)!; k.vol += Number(r.vu); k.pools.set(r.pool, { n: Number(r.n), usd: Number(r.pu), block: Number(r.b) }); }
  }
  for (const [t, ps] of here) {
    const k = known.get(t);
    if (k) for (const p of ps) {
      const l = k.pools.get(p.pool);
      k.vol += p.usd;
      k.pools.set(p.pool, { n: (l ? weight(l, p.block) : 0) + 1, usd: p.priceUsd, block: p.block });
    }
  }
  const out = new Map<string, Bridge>();
  for (const t of need) {
    const k = known.get(t)!, main = mainPools(k.pools, to);
    if (!main.size) continue;
    const ps = (here.get(t) ?? []).filter((p) => main.has(p.pool)).map((p) => p.priceUsd).sort((a, b) => a - b);
    const usd = ps.length ? ps[Math.floor(ps.length / 2)] : [...main.values()].reduce((a, p) => (p.block > a.block ? p : a)).usd;
    if (usd) out.set(t, { dec: decimals.get(t)!, usd, vol: k.vol });
  }
  return out;
}

/** The same rule for the API's reads at the tip (cards.ts, the live stream): tokens' last USD price in a day from their
 *  main pools, their ≥ $100 volume in it, and the part of it in the last hour. */
export async function bridgesNow(tokens: string[]): Promise<Map<string, { usd: number; vol: number; hour: number }>> {
  if (!tokens.length) return new Map();
  const got = await rows<{ token: string; pu: number; vu: number; hu: number }>(
    `SELECT token, argMax(px, at) AS pu, sum(v) AS vu, sum(h) AS hu FROM (
       SELECT token, pool, argMax(price_usd, (block, log_index)) AS px, max((block, log_index)) AS at, sum(usd) AS v, sumIf(usd, time >= now() - INTERVAL 1 HOUR) AS h,
         count() AS n, max(n) OVER (PARTITION BY token) AS top
       FROM ev_prices WHERE token IN {t:Array(String)} AND quote IN ({w:String}, {n:String}, {u:String})
         AND verified = 1 AND usd >= 100 AND sign = 1 AND time >= now() - INTERVAL 1 DAY GROUP BY token, pool)
     WHERE n * 10 >= top GROUP BY token`, { t: tokens, w: WETH, n: NATIVE_ETH, u: USDG });
  return new Map(got.map((r) => [r.token, { usd: Number(r.pu), vol: Number(r.vu), hour: Number(r.hu) }]));
}
