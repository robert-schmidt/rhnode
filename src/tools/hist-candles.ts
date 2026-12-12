// 1-minute candles before go-live (2026-11-02), from the swaps the history pass keeps (kept_swaps): each swap priced by
// the live projector's own priceSwap, written to hist_prices, whose view (migration 032) adds it to agg_candles_1m with
// the live view's expression. kept_swaps is sorted by (pool, block, log_index), so it's read in 256 slices by the pool's
// first two hex digits, each in key order: one read of the range in all (~22 GiB for Sep–Oct, measured), and the same
// batches on a re-run, so a slice redone after a crash is dropped by the dedup tokens instead of counted twice.
// ETH/USD: per ETH_BUCKET blocks, the median of ≥ $100 ETH/USDG swaps in verified pools, carried forward (the live
// projector takes it per tick range). Runs in the "bulk" workload. Token/token pools and pools resolved after that run
// got no candles in it: `--missing` adds them, the pools with swaps before go-live and no candle before it, a
// pool batch at a time, token/token pools priced through bridges (hist-trades.ts loadBridges), ETH/USD from the candles.
// `--curves <until-block>` (2026-11-29): the same for the launchpad curves decoded since that day (Flap, hood.fun, Bags:
// migrations 043/044), whose history venue-repass.ts wrote to kept_swaps: every curve pool with no candle below
// until-block (the first block venue-backfill priced from the raw logs), go-live or not. Every curve without a candle
// is in it, so its first run also gave the Pons curves quoted in a stock token theirs, through a bridge as --missing
// does for a token/token pool (they had none before go-live: --missing leaves curves out; NVDA 32K curves, SPCX 15K,
// SPY 7K…, 3M+ swaps). A curve whose swaps were all dust is read again each run and stays without.
// `--to <date>` (2026-12-12; the main run, --missing and --curves): stop at that date instead of go-live, with its own cursor 'hist_candles_pre', for the
// months before the default start: `hist-candles.ts --to 2026-09-01 2026-06-01` priced June..August (kept_swaps goes back to 2026-05-22)
// without adding Sep-Nov a second time (candle rows are summed).
// `node src/tools/hist-candles.ts [--missing|--fix|--curves <until-block>] [from-date]` (default 2026-09-01) up to go-live; the full run resumes at
// ctl_cursors 'hist_candles', --missing by leaving out the pools that have candles by then. `--fix` re-prices only the
// (pool, minute)s listed in table hist_fix into hist_fix_prices (both made by hand, rows like hist_prices), to be checked
// and then swapped in: the runs before the tick-limit rule (prices.ts LIMIT_TICK) left 8,699 minutes at 1e41..1e50 USD.
import { createClient } from "@clickhouse/client";
import { cfg } from "../config.ts";
import { ch, insert, rows, workload } from "../ch.ts";
import { NATIVE_ETH, USDG, WETH } from "../chain/constants.ts";
import { priceSwap, QUOTE_DECIMALS, sides, type Swap } from "../projector/prices.ts";
import { atOrBefore, loadBridges } from "./hist-trades.ts";

const ETH_BUCKET = 1_000, FLUSH = 50_000;
type Row = Swap & { block: string; tx_index: number; log_index: number; tx_hash: string; time: string; pool: string; tx_from: string; verified: number };
// No JOIN to pools in the swap reads: with one, ClickHouse sorts the whole result instead of reading in key order
// (3.4 GiB and killed at 13.5M rows of one pool; without, the pool's 34M rows take 954 MiB, 2026-11-02). Pools are
// fetched apart and attached here.
const SWAP_COLS = `s.block, s.tx_index, s.log_index, s.tx_hash, s.time, s.venue, s.pool, toString(s.amount0) AS a0, toString(s.amount1) AS a1,
  toString(s.sqrt_price_x96) AS sqrt, s.tx_from`;
type PoolRow = { pool: string; token0: string; token1: string; verified: number };

/** PURE. ETH/USD at a block: the last bucket at or before it that has a median (the first one before any). */
export function ethUsdAt(keys: number[], med: Map<number, number>, block: number): number | null {
  const b = Math.floor(block / ETH_BUCKET);
  let lo = 0, hi = keys.length - 1, at = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (keys[m] <= b) { at = m; lo = m + 1; } else hi = m - 1; }
  return keys.length ? med.get(keys[Math.max(0, at)])! : null;
}

async function main(fromDate: string, toDate = "") {
  const from = Math.floor(Date.parse(`${fromDate}T00:00:00Z`) / 1000), to = toDate ? Math.floor(Date.parse(`${toDate}T00:00:00Z`) / 1000) : 4294967295;
  if (!(to > from)) throw new Error("hist-candles: --to must be after the from-date");
  const cursor = toDate ? "hist_candles_pre" : "hist_candles", tag = toDate ? `${fromDate}..${toDate}` : fromDate;
  const [g] = await rows<{ block: string }>("SELECT block FROM ctl_cursors FINAL WHERE name = 'golive'");
  const golive = Number(g.block), r = { from, to, g: golive };
  // A long read streams for minutes: its own client, so the shared one's 60 s timeout doesn't cut it.
  const long = createClient({ ...cfg.clickhouse, request_timeout: 3_600_000, clickhouse_settings: { workload: "bulk" } });

  // ETH/USD per bucket, from the verified ETH/USDG pools (814 on 2026-11-01). One pool at a time, in key order: all of
  // them in one FINAL read took 4.7 GiB and hit the server's cap; the busiest alone is 530 MiB, 7.7 s (2026-11-01).
  const ethPools = await rows<PoolRow>(
    `SELECT pool, token0, token1, verified FROM pools FINAL WHERE verified = 1 AND ok = 1 AND ((token0 IN {e:Array(String)} AND token1 = {u:String}) OR (token1 IN {e:Array(String)} AND token0 = {u:String}))`,
    { e: [WETH, NATIVE_ETH], u: USDG });
  const byBucket = new Map<number, number[]>();
  for (const pool of ethPools) {
    const rs = await long.query({
      query: `SELECT ${SWAP_COLS} FROM kept_swaps AS s FINAL
        WHERE s.pool = {p:String} AND s.time >= toDateTime({from:UInt32}) - INTERVAL 1 DAY AND s.time < toDateTime({to:UInt32}) + INTERVAL 1 DAY AND s.block < {g:UInt64} AND s.sign = 1 ORDER BY s.block, s.log_index`,
      query_params: { ...r, p: pool.pool }, format: "JSONEachRow",
    });
    for await (const chunk of rs.stream()) for (const row of chunk) {
      const s = { ...row.json<Row>(), ...pool }, p = priceSwap(s, 18, 1);
      if (!p || p.quote !== USDG || p.quoteAmount < 100) continue;
      const b = Math.floor(Number(s.block) / ETH_BUCKET);
      (byBucket.get(b) ?? byBucket.set(b, []).get(b)!).push(p.price);
    }
  }
  const med = new Map([...byBucket].map(([b, ps]) => [b, ps.sort((x, y) => x - y)[Math.floor(ps.length / 2)]]));
  const keys = [...med.keys()].sort((a, b) => a - b);
  console.log(`[hist-candles] ${tag} (${from}) .. ${toDate ? toDate : `go-live ${golive}`}; ETH/USD in ${keys.length} buckets from ${ethPools.length} pools`);

  const decimals = new Map<string, number>(Object.entries(QUOTE_DECIMALS));
  const [c] = await rows<{ block: string; hash: string }>("SELECT block, hash FROM ctl_cursors FINAL WHERE name = {n:String}", { n: cursor });
  const start = c?.hash === tag ? Number(c.block) : 0;
  let swaps = 0, priced = 0;
  const t0 = Date.now();
  for (let i = start; i < 256; i++) {
    const pre = `0x${i.toString(16).padStart(2, "0")}`;
    let buf: Row[] = [], n = 0;
    const flush = async () => {
      const toks = [...new Set(buf.flatMap((s) => [s.token0, s.token1]))].filter((t) => !decimals.has(t));
      // 2,000 a query: June-August's pools trade little each, so a 50K-swap batch names up to 50K tokens, and the HTTP form
      // field holding them was over the server's 1 MiB cap ("Field value too long", 2026-12-12)
      for (let i = 0; i < toks.length; i += 2_000) for (const d of await rows<{ token: string; decimals: number }>(
        "SELECT token, decimals FROM serve_tokens FINAL WHERE token IN {t:Array(String)}", { t: toks.slice(i, i + 2_000) })) decimals.set(d.token, d.decimals);
      const out = [];
      for (const s of buf) {
        const eth = ethUsdAt(keys, med, Number(s.block));
        const p = priceSwap(s, decimals.get(sides(s.token0, s.token1)?.token ?? ""), eth);
        if (!p) continue;
        out.push({
          block: s.block, tx_index: s.tx_index, log_index: s.log_index, tx_hash: s.tx_hash, time: s.time, pool: s.pool, venue: s.venue,
          token: p.token, quote: p.quote, token_delta: p.tokenDelta.toString(), quote_delta: p.quoteDelta.toString(),
          quote_amount: p.quoteAmount, usd: p.usd, price: p.price, price_usd: p.priceUsd, eth_usd: eth ?? 0,
          tx_from: s.tx_from, verified: s.verified, sign: 1,
        });
      }
      await insert("hist_prices", out, `hist-candles:${tag}:${pre}:${n++}`);
      swaps += buf.length; priced += out.length; buf = [];
    };
    const pools = new Map((await rows<PoolRow>(
      "SELECT pool, token0, token1, verified FROM pools FINAL PREWHERE pool LIKE {like:String} WHERE ok = 1", { like: `${pre}%` })).map((p) => [p.pool, p]));
    const rs = await long.query({
      query: `SELECT ${SWAP_COLS} FROM kept_swaps AS s FINAL
        WHERE s.pool LIKE {like:String} AND s.time >= toDateTime({from:UInt32}) AND s.time < toDateTime({to:UInt32}) AND s.block < {g:UInt64} AND s.sign = 1
        ORDER BY s.pool, s.block, s.log_index`,
      query_params: { ...r, like: `${pre}%` }, format: "JSONEachRow",
    });
    for await (const chunk of rs.stream()) {
      for (const row of chunk) { const s = row.json<Row>(), p = pools.get(s.pool); if (p) buf.push({ ...s, ...p }); }
      if (buf.length >= FLUSH) await flush();
    }
    if (buf.length) await flush();
    await ch.insert({ table: "ctl_cursors", values: [{ name: cursor, block: i + 1, hash: tag, version: Date.now() }], format: "JSONEachRow" });
    console.log(JSON.stringify({ at: new Date().toISOString(), slice: pre, swaps, priced, s: Math.round((Date.now() - t0) / 1000) }));
  }
  console.log(`[hist-candles] done: ${swaps} swaps, ${priced} priced, ${Math.round((Date.now() - t0) / 1000)} s`);
}

/** The pools left out of the full run: 1,000 at a time, each batch's swaps of the whole range read once in key order.
 *  Resumable: a pool done has candles, so a re-run leaves it out. ponytail: a run stopped inside a batch leaves that
 *  batch's later chunks out for good (their pools have candles by then); re-run with a fresh hist_prices pass if it matters. */
async function missing(fromDate: string, fix = false, curvesUntil = 0, toDate = "") {
  const from = Math.floor(Date.parse(`${fromDate}T00:00:00Z`) / 1000), toTs = toDate ? Math.floor(Date.parse(`${toDate}T00:00:00Z`) / 1000) : 0;
  if (toDate && !(toTs > from)) throw new Error("hist-candles: --to must be after the from-date");
  // --to (2026-12-12): the pass for the months before a date (June-August 2026, whose pools have candles from September on, so
  // "has a candle in the range" must be read inside [from, to) too); its cursor and dedup tokens carry the range
  const fd = toDate ? `${fromDate}..${toDate}` : fromDate, upto = toDate ? " AND time < toDateTime({gt:UInt32})" : "";
  const [g] = curvesUntil ? [{ block: String(curvesUntil) }] : await rows<{ block: string }>("SELECT block FROM ctl_cursors FINAL WHERE name = 'golive'");
  // --curves: the bound's time is the last kept curve trade below it (raw rows that old are going or gone)
  const [gt] = await rows<{ t: number }>(curvesUntil
    ? "SELECT toUnixTimestamp(max(time)) + 1 AS t FROM kept_swaps WHERE venue = 'curve' AND time >= toDateTime({from:UInt32}) AND block < {g:UInt64}"
    : "SELECT toUnixTimestamp(min(time)) AS t FROM ev_swaps WHERE block >= {g:UInt64} AND block < {g:UInt64} + 1000", { g: g.block, from });
  const golive = toTs ? Math.min(toTs, Number(gt.t) || toTs) : Number(gt.t), // (gt.t is 0 once ev_swaps no longer holds go-live: its 14-day TTL)
     r = { from, g: g.block, gt: golive };
  const traded = await rows<{ pool: string }>(fix ? "SELECT DISTINCT pool FROM hist_fix"
    : `SELECT DISTINCT pool FROM kept_swaps WHERE time >= toDateTime({from:UInt32}) AND block < {g:UInt64}${upto} AND venue ${curvesUntil ? "=" : "!="} 'curve'`, r);
  const candled = new Set(fix ? [] : (await rows<{ pool: string }>(
    "SELECT DISTINCT pool FROM agg_candles_1m WHERE minute >= toDateTime({from:UInt32}) AND minute < toDateTime({gt:UInt32})", r)).map((x) => x.pool));
  const only = fix ? "AND (s.pool, toStartOfMinute(s.time)) IN (SELECT pool, minute FROM hist_fix)" : "", into = fix ? "hist_fix_prices" : "hist_prices";
  const tag = fix ? "hist-candles-fix" : curvesUntil ? "hist-candles-curves" : "hist-candles-missing";
  const cursor = !fix && !curvesUntil; // a swap with a price word always has its price, so a pool done has candles: no cursor needed
  const want = traded.map((x) => x.pool).filter((x) => !candled.has(x));
  const pools = new Map<string, PoolRow>();
  for (let i = 0; i < want.length; i += 1_000)
    for (const p of await rows<PoolRow>("SELECT pool, token0, token1, verified FROM pools FINAL PREWHERE pool IN {p:Array(String)} WHERE ok = 1", { p: want.slice(i, i + 1_000) }))
      if (!(p.token0 in QUOTE_DECIMALS && p.token1 in QUOTE_DECIMALS)) pools.set(p.pool, p);
  const decimals = new Map<string, number>(Object.entries(QUOTE_DECIMALS));
  const toks = [...new Set([...pools.values()].flatMap((p) => [p.token0, p.token1]))].filter((t) => !decimals.has(t));
  for (let i = 0; i < toks.length; i += 1_000)
    for (const d of await rows<{ token: string; decimals: number }>("SELECT token, decimals FROM serve_tokens FINAL WHERE decimals >= 0 AND token IN {t:Array(String)}", { t: toks.slice(i, i + 1_000) }))
      decimals.set(d.token, d.decimals);
  const isBridged = (p: PoolRow) => !(p.token0 in QUOTE_DECIMALS) && !(p.token1 in QUOTE_DECIMALS);
  // --missing resumes after the last pool it finished (ctl_cursors 'hist_candles_missing', hash = from-date:pool): the
  // server's memory cap stopped it three times on 2026-11-06, and each restart redid every pool that had no price
  const [rc] = !cursor ? [] : await rows<{ hash: string }>("SELECT hash FROM ctl_cursors FINAL WHERE name = 'hist_candles_missing'");
  const after = rc?.hash.startsWith(`${fd}:`) ? rc.hash.slice(fd.length + 1) : "";
  const ids = [...pools.keys()].sort().filter((id) => id > after);
  const mark = (hash: string) => ch.insert({ table: "ctl_cursors", values: [{ name: "hist_candles_missing", block: 0, hash, version: Date.now() }], format: "JSONEachRow" });
  if (after) console.log(`[hist-candles --missing] resuming after ${after}`);
  console.log(`[hist-candles --missing] ${traded.length} pools traded before go-live, ${want.length} without candles, ${pools.size} resolved to price`);
  const eth = new Map((await rows<{ m: number; c: number }>(
    `SELECT toUnixTimestamp(minute) AS m, argMax(c, v) AS c FROM (SELECT minute, pool, argMaxMerge(close) AS c, sum(volume_usd) AS v FROM agg_candles_1m
     WHERE token IN ({w:String}, {n:String}) AND quote = {u:String} AND minute >= toDateTime({from:UInt32}) - INTERVAL 1 DAY AND minute < toDateTime({gt:UInt32})
     GROUP BY minute, pool) GROUP BY m`, { ...r, w: WETH, n: NATIVE_ETH, u: USDG })).map((x) => [Number(x.m), Number(x.c)]));
  const ek = [...eth.keys()].sort((a, b) => a - b);
  const long = createClient({ ...cfg.clickhouse, request_timeout: 3_600_000, clickhouse_settings: { workload: "bulk", max_threads: 2 } });
  let swaps = 0, priced = 0;
  const t0 = Date.now();
  // --fix: 100 pools a batch; 1,000 hit the server's memory cap in the FINAL merge 3 times after a catch-up (2026-11-02)
  // --missing: 500, as 1,000 hit it under load (2026-11-06 00:53, 02:35)
  const per = fix ? 100 : 500;
  for (let i = 0; i < ids.length; i += per) {
    const batch = ids.slice(i, i + per);
    const bt = [...new Set(batch.flatMap((id) => { const p = pools.get(id)!; return isBridged(p) ? [p.token0, p.token1] : []; }))].filter((t) => decimals.has(t));
    const { bridgesAt } = await loadBridges(bt, from, golive, decimals);
    const rs = await long.query({
      query: `SELECT ${SWAP_COLS}, toUnixTimestamp(s.time) AS ts FROM kept_swaps AS s FINAL
        WHERE s.pool IN {p:Array(String)} AND s.time >= toDateTime({from:UInt32}) AND s.block < {g:UInt64} ${upto.replace("time", "s.time")} AND s.sign = 1 ${only}
        ORDER BY s.pool, s.block, s.log_index`,
      query_params: { ...r, p: batch }, format: "JSONEachRow",
    });
    let out: object[] = [], n = 0;
    for await (const chunk of rs.stream()) {
      for (const row of chunk) {
        const w = row.json<Row & { ts: number }>(), s = { ...w, ...pools.get(w.pool)! }, ts = Number(w.ts);
        const br = isBridged(s) ? bridgesAt(ts, s) : undefined;
        const e1 = atOrBefore(ek, eth, ts - (ts % 60)), p = priceSwap(s, decimals.get(sides(s.token0, s.token1, br)?.token ?? ""), e1, br);
        swaps++;
        if (!p) continue;
        out.push({
          block: s.block, tx_index: s.tx_index, log_index: s.log_index, tx_hash: s.tx_hash, time: s.time, pool: s.pool, venue: s.venue,
          token: p.token, quote: p.quote, token_delta: p.tokenDelta.toString(), quote_delta: p.quoteDelta.toString(),
          quote_amount: p.quoteAmount, usd: p.usd, price: p.price, price_usd: p.priceUsd, eth_usd: e1 ?? 0,
          tx_from: s.tx_from, verified: s.verified, sign: 1,
        });
      }
      if (out.length >= FLUSH) { await insert(into, out, `${tag}:${fd}:${batch[0]}:${n++}`); priced += out.length; out = []; }
    }
    if (out.length) { await insert(into, out, `${tag}:${fd}:${batch[0]}:${n++}`); priced += out.length; }
    if (cursor) await mark(`${fd}:${batch[batch.length - 1]}`);
    console.log(JSON.stringify({ at: new Date().toISOString(), pools: Math.min(i + per, ids.length), of: ids.length, bridgeTokens: bt.length, swaps, priced, s: Math.round((Date.now() - t0) / 1000) }));
  }
  if (cursor) await mark(""); // done: a later run starts over
  console.log(`[hist-candles --missing] done: ${swaps} swaps, ${priced} priced, ${Math.round((Date.now() - t0) / 1000)} s`);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const ti = args.indexOf("--to"), toDate = ti >= 0 ? args.splice(ti, 2)[1] ?? "" : "";
  if (ti >= 0 && !/^\d{4}-\d{2}-\d{2}$/.test(toDate)) throw new Error("usage: hist-candles.ts --to <yyyy-mm-dd> [from-date]");
  const fix = args[0] === "--fix", curves = args[0] === "--curves" ? Number(args[1]) : 0, miss = fix || args[0] === "--missing";
  if (toDate && fix) throw new Error("hist-candles: --to goes with the main run, --missing or --curves, not --fix");
  if (args[0] === "--curves" && !(curves > 0)) throw new Error("usage: hist-candles.ts --curves <until-block> [from-date]");
  const date = (curves ? args[2] : miss ? args[1] : args[0]) ?? "2026-09-01";
  await workload.run("bulk", () => (miss || curves ? missing(date, fix, curves, toDate) : main(date, toDate)));
  process.exit(0); // own exit: open sockets would keep a one-off alive
}
