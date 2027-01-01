// One-off (2026-10-31): a venue's trades from go-live up to when ingest started decoding it (curves: migration 021; Metric
// OMM: 023; PancakeSwap v3's event, stored as v3: the same deploy), from the logs raw_logs still holds (RAW_TTL_DAYS).
// Each chunk: the logs → ev_swaps (decodeSwap, as ingest does), the pools the projector hasn't resolved (curves' come
// from their launch), then prices and trades for just those swaps (the range's others are priced and traded already);
// candles follow from ev_prices. Idempotent per chunk (dedup tokens).
// `node src/tools/venue-backfill.ts <curve|omm|pancake> [from] [to]` (pancake needs `to`: its rows are venue v3); exits when done.
import { cfg } from "../config.ts";
import { insert, inSpan, rows, span } from "../ch.ts";
import { upstream } from "../chain/upstream.ts";
import { CLINK_CURVE, FLAP_PORTAL, HOODFUN_LAUNCHPAD } from "../chain/constants.ts";
import { BAGS_BUY, BAGS_SELL, CLINK_TRADE, decodeSwap, FLAP_BUY, FLAP_SELL, HOODFUN_TRADE, PONS_CURVE_BUY, PONS_CURVE_SELL, SWAP_MAKER, SWAP_METRIC, SWAP_PANCAKE_V3 } from "../chain/swaplog.ts";
import { resolvePools } from "../projector/pools.ts";
import { derivePrices, type Only } from "../projector/prices.ts";
import { deriveTrades } from "../projector/trades.ts";

const VENUES: Record<string, { topics: string[]; emitters: string; only: (pools: string[]) => Only }> = {
  curve: { topics: [PONS_CURVE_BUY, PONS_CURVE_SELL], emitters: "AND address IN (SELECT pool FROM pools FINAL WHERE venue = 'curve')", only: () => ({ tag: "curve", venue: "curve" }) },
  omm: { topics: [SWAP_METRIC], emitters: "", only: () => ({ tag: "omm", venue: "omm" }) },
  maker: { topics: [SWAP_MAKER], emitters: "", only: (pools) => ({ tag: "maker", pools }) }, // then trades-refill.ts: a tx with a trade already isn't looked at here
  pancake: { topics: [SWAP_PANCAKE_V3], emitters: "", only: (pools) => ({ tag: "pancake", pools }) },
  // Flap's portal curves (2026-11-29, migration 043, which also makes their pools rows): venue 'curve' like Pons', so by pool
  flap: { topics: [FLAP_BUY, FLAP_SELL], emitters: `AND address = '${FLAP_PORTAL}'`, only: (pools) => ({ tag: "flap", pools }) },
  // hood.fun's and Bags' curves (2026-11-29, migration 044): their pools rows come from the launches, so venue-repass
  // (which re-reads those) runs first; a Bags curve is known by its pools row, as a Pons curve is
  hoodfun: { topics: [HOODFUN_TRADE], emitters: `AND address = '${HOODFUN_LAUNCHPAD}'`, only: (pools) => ({ tag: "hoodfun", pools }) },
  bags: { topics: [BAGS_BUY, BAGS_SELL], emitters: "AND address IN (SELECT pool FROM pools FINAL WHERE venue = 'curve')", only: (pools) => ({ tag: "bags", pools }) },
  clink: { topics: [CLINK_TRADE], emitters: `AND address = '${CLINK_CURVE}'`, only: (pools) => ({ tag: "clink", pools }) }, // venue-repass clink first, as above
};
const venue = process.argv[2], v = VENUES[venue];
if (!v || (venue !== "curve" && venue !== "omm" && !process.argv[4])) throw new Error("usage: venue-backfill.ts <curve|omm|maker|pancake|flap|hoodfun|bags|clink> [from] [to] (to required but for curve and omm)");
const up = upstream(cfg.upstreamHttp, { attempts: 4, timeoutMs: 60_000 });
const CHUNK = 20_000; // ~35 min of chain
const [lo] = await rows<{ b: string }>("SELECT min(number) AS b FROM raw_blocks");
const first = async () => Number((await rows<{ b: string }>("SELECT min(block) AS b FROM ev_swaps WHERE venue = {v:String}", { v: venue }))[0].b);
const from = Number(process.argv[3] ?? lo.b), to = process.argv[4] ? Number(process.argv[4]) : await first() - 1;
console.log(`${venue} backfill ${from}..${to}`);
let swaps = 0, prices = 0, trades = 0;
const t0 = Date.now();
// DERIVE=<tag>: no logs are read and no swap is written; the venue's swaps already in ev_swaps get the prices and trades
// they lack, under that tag (flap: after venue-repass has made the pools rows of the curves older than go-live).
const DERIVE = process.env.DERIVE ?? "";
if (DERIVE && venue !== "flap") throw new Error("DERIVE: flap only");
for (let b = from; b <= to; b += CHUNK) {
  const e = Math.min(to, b + CHUNK - 1), r = { from: b - 1, to: e, ...await span(b - 1, e), topics: v.topics };
  if (DERIVE) {
    const ps = (await rows<{ pool: string }>(`SELECT DISTINCT pool FROM ev_swaps WHERE block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()}
      AND emitter = '${FLAP_PORTAL}' AND venue = 'curve'`, r)).map((x) => x.pool), o = { tag: DERIVE, pools: ps };
    if (ps.length) { prices += await derivePrices(b - 1, e, o); trades += await deriveTrades(b - 1, e, o); }
    console.log(JSON.stringify({ to: e, pools: ps.length, prices, trades, s: Math.round((Date.now() - t0) / 1000) }));
    continue;
  }
  const logs = await rows<{ block: string; tx_index: number; log_index: number; tx_hash: string; time: string; address: string; topic0: string;
    topic1: string; topic2: string; topic3: string; data: string; keep: number; tx_from: string }>(
    `SELECT l.block, l.tx_index, l.log_index, l.tx_hash, l.time, l.address, l.topic0, l.topic1, l.topic2, l.topic3, l.data, l.keep, t.from AS tx_from
     FROM (SELECT * FROM raw_logs WHERE topic0 IN {topics:Array(String)} ${v.emitters}
       AND block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()} AND sign = 1) AS l
     INNER JOIN (SELECT block, tx_index, \`from\` FROM raw_txs WHERE block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()} AND sign = 1) AS t
       ON t.block = l.block AND t.tx_index = l.tx_index`, r);
  const out = logs.flatMap((l) => {
    const s = decodeSwap({ address: l.address, topics: [l.topic0, l.topic1, l.topic2, l.topic3], data: l.data });
    return s ? [{ block: l.block, tx_index: l.tx_index, log_index: l.log_index, tx_hash: l.tx_hash, time: l.time, keep: l.keep, sign: 1,
      venue: s.venue, pool: s.pool, emitter: l.address, sender: s.sender, recipient: s.recipient ?? "", tx_from: l.tx_from,
      amount0: s.amount0.toString(), amount1: s.amount1.toString(), sqrt_price_x96: (s.sqrtPriceX96 ?? 0n).toString(), liquidity: "0", tick: 0, fee: 0 }] : [];
  });
  await insert("ev_swaps", out, `${venue}-backfill:${b}-${e}`);
  const pools = [...new Set(out.map((s) => s.pool))];
  if (["omm", "maker", "pancake"].includes(venue) && pools.length) await resolvePools(up, up, b - 1, e, pools); // just these: every unknown v4 pool is a whole-chain getLogs
  swaps += out.length;
  const only = v.only(pools);
  if (out.length) { prices += await derivePrices(b - 1, e, only); trades += await deriveTrades(b - 1, e, only); }
  console.log(JSON.stringify({ to: e, swaps, prices, trades, s: Math.round((Date.now() - t0) / 1000) }));
}
process.exit(0);
