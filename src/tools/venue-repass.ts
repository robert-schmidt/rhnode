// One-off (2026-10-31): a venue's trades for the blocks the history pass walked before ingest's decoder knew it (curves:
// migration 021; Metric OMM: 023; PancakeSwap v3's event: the same deploy): go-live down to where the pass was at that deploy. Per 50K blocks one topic-filtered eth_getLogs on
// our node (100K took ~15 s on 2026-10-31, ~1.5 s on 2026-11-29), the signer of each tx (the decoder's tx_from), then hist_swaps → kept_swaps
// forever, as the pass writes them. kept_swaps replaces by (pool, block, log_index), so overlapping the pass is harmless.
// `node src/tools/venue-repass.ts <curve|omm|pancake>[,…]|flap|hoodfun|bags|clink <from> <to>`; exits when done.
import { cfg } from "../config.ts";
import { insert } from "../ch.ts";
import { upstream } from "../chain/upstream.ts";
import { CLINK_CURVE, CLINK_V3_FACTORY, CLINK_V4_FACTORY, FLAP_PORTAL, HOODFUN_LAUNCHPAD } from "../chain/constants.ts";
import { registryEntries } from "../chain/registry.ts";
import { BAGS_BUY, BAGS_SELL, CLINK_TRADE, decodeSwap, FLAP_BUY, FLAP_SELL, HOODFUN_TRADE, PONS_CURVE_BUY, PONS_CURVE_SELL, SWAP_METRIC, SWAP_PANCAKE_V3 } from "../chain/swaplog.ts";
import { registryRow, type RpcLog } from "../ingest/decode.ts";

type Log = { address: string; topics: string[]; data: string; blockNumber: string; transactionIndex: string; logIndex: string; transactionHash: string; blockTimestamp: string };
const up = upstream(cfg.upstreamHttp, { attempts: 4, timeoutMs: 300_000, ordered: true });
const hex = (n: number) => "0x" + n.toString(16);
// A launchpad's curves (2026-11-29, migrations 043/044): its trades and, with them, the launchpad's event that makes each
// curve's pools row, through the registry into hist_pools (Flap: TokenQuoteSet; hood.fun, Bags: the launch, registry.ts
// curvePool). Alone, never with another venue: Flap's and hood.fun's scans are filtered by the launchpad's address (a
// Bags curve is a contract per token, so its scan is by topic). Bags' launches are also written again (hist_launches
// replaces the kept row): the first factory's launches read before that day don't name their curve.
// Clink (2026-12-31): all three of its contracts, every launch and listing.
const CLINKS = [CLINK_CURVE, CLINK_V4_FACTORY, CLINK_V3_FACTORY];
const PADS: Record<string, { address?: string | string[]; reg: string[]; launches?: boolean }> = {
  flap: { address: FLAP_PORTAL, reg: ["0x3ceb902d3c555c21c3415b6aa839104b18e4825b2f8324011ff979089a507a8c"] },
  hoodfun: { address: HOODFUN_LAUNCHPAD, reg: ["0x91de26bc430b3a4f1d6cfb11d72f2e5ca75d7622d37b2a88a8998ec28e747a11"] },
  bags: { reg: ["0xf14df69f42401aca6b8db1f415b9c18809e05ea2ef9aa7ee50a47bc6c2f9c6ff", "0x643b3b606052cbadac2f906ad0b462da99eda2a1d4f824d315d7f6edd3e4cced", "0x7abc18474707e0197bbf0490f17efabb6cb1080b3aad906fc0e33d533b3f30b9"], launches: true },
  clink: { address: CLINKS, reg: registryEntries.filter((e) => CLINKS.includes(e.address)).map((e) => e.topic0), launches: true },
};
const TOPICS = { curve: [PONS_CURVE_BUY, PONS_CURVE_SELL], omm: [SWAP_METRIC], pancake: [SWAP_PANCAKE_V3], flap: [FLAP_BUY, FLAP_SELL, ...PADS.flap.reg],
  hoodfun: [HOODFUN_TRADE, ...PADS.hoodfun.reg], bags: [BAGS_BUY, BAGS_SELL, ...PADS.bags.reg], clink: [CLINK_TRADE, ...PADS.clink.reg] } as const;
// several at once (omm,pancake): one scan of the node
const venue = process.argv[2] ?? "", keys = venue.split(",") as (keyof typeof TOPICS)[], topics = keys.flatMap((v) => TOPICS[v] ?? []);
const [from, to] = [Number(process.argv[3]), Number(process.argv[4])];
if (!keys.every((k) => TOPICS[k]) || !(from > 0 && to >= from) || (keys.some((k) => PADS[k]) && keys.length > 1)) throw new Error("usage: venue-repass.ts <curve|omm|pancake>[,…]|flap|hoodfun|bags|clink <from> <to>");
const pad = PADS[venue], reg = new Set(pad?.reg ?? []), address = pad?.address ? { address: pad.address } : {};
// 50K blocks a scan: a failover endpoint refuses more (pocket.network: "block range exceeds maximum 50000"), which ended
// a 100K-chunk run when our node was too busy to answer (2026-11-29)
const CHUNK = 50_000, PAR = 32;
let swaps = 0;
const t0 = Date.now();
for (let e = to; e >= from; e -= CHUNK) { // newest first, like the pass
  const b = Math.max(from, e - CHUNK + 1);
  const all = await up.call<Log[]>("eth_getLogs", [{ ...address, fromBlock: hex(b), toBlock: hex(e), topics: [[...topics]] }]);
  // a failover endpoint can answer without the block's time (the official RPC's getLogs says 0x0): rows written with
  // time 0 land in 1970's partition (38 swaps of the first flap run, 2026-11-29), so ask for those blocks' own
  const noTime = [...new Set(all.filter((l) => !Number(l.blockTimestamp)).map((l) => l.blockNumber))], ts = new Map<string, string>();
  for (let i = 0; i < noTime.length; i += PAR) await Promise.all(noTime.slice(i, i + PAR).map(async (n) => ts.set(n, (await up.call<{ timestamp: string }>("eth_getBlockByNumber", [n, false])).timestamp)));
  for (const l of all) if (!Number(l.blockTimestamp)) l.blockTimestamp = ts.get(l.blockNumber)!;
  const logs = all.filter((l) => !reg.has(l.topics[0])), pools = { ev_pools: [], ev_launches: [] } as Parameters<typeof registryRow>[2];
  for (const l of all) if (reg.has(l.topics[0])) registryRow({ ...l, blockHash: "" } as RpcLog, { block: Number(l.blockNumber), tx_index: Number(l.transactionIndex),
    log_index: Number(l.logIndex), tx_hash: l.transactionHash.toLowerCase(), time: Number(l.blockTimestamp), keep: 0, sign: 1 }, pools);
  await insert("hist_pools", pools.ev_pools, `${venue}-repass-pools:${b}-${e}`);
  if (pad?.launches) await insert("hist_launches", pools.ev_launches, `${venue}-repass-launches:${b}-${e}`);
  const txs = [...new Set(logs.map((l) => l.transactionHash.toLowerCase()))], signer = new Map<string, string>();
  for (let i = 0; i < txs.length; i += PAR) {
    await Promise.all(txs.slice(i, i + PAR).map(async (h) => {
      const t = await up.call<{ from: string }>("eth_getTransactionByHash", [h]);
      signer.set(h, t.from.toLowerCase());
    }));
  }
  const out = logs.flatMap((l) => {
    const s = decodeSwap({ address: l.address, topics: l.topics, data: l.data }), h = l.transactionHash.toLowerCase();
    return s ? [{ block: Number(l.blockNumber), tx_index: Number(l.transactionIndex), log_index: Number(l.logIndex), tx_hash: h,
      time: Number(l.blockTimestamp), keep: 0, sign: 1, venue: s.venue, pool: s.pool, emitter: l.address.toLowerCase(), sender: s.sender,
      recipient: s.recipient ?? "", tx_from: signer.get(h)!, amount0: s.amount0.toString(), amount1: s.amount1.toString(),
      sqrt_price_x96: (s.sqrtPriceX96 ?? 0n).toString(), liquidity: "0", tick: 0, fee: 0 }] : [];
  });
  await insert("hist_swaps", out, `${venue.replace(",", "+")}-repass:${b}-${e}`);
  swaps += out.length;
  console.log(JSON.stringify({ at: new Date().toISOString(), from: b, swaps, s: Math.round((Date.now() - t0) / 1000) }));
}
process.exit(0);
