// What an unclean stop lost (2026-12-30). ClickHouse can keep an insert's dedup token and lose its rows, table by table
// (power cuts of 2026-11-04, -13 and -14), so a batch may be in one table and not in its neighbour. This decodes the
// given blocks from our node again and compares every 10-block batch with what the forever tables hold. Reads only.
// `node src/tools/crash-check.ts FROM-TO [FROM-TO …]` prints a line per batch that differs, as JSON.
// FIX=1 (ranges a crash really hit, from a run without it; FIX=dry first: counts only) writes what these batches lack. Every table it writes replaces
// by key, so a row that is there already is not counted twice. The summed aggregates (agg_balances, agg_native_*,
// agg_chain_hourly) are not touched here: a sum needs its own proof first. kept_swaps/logs/txs/native hold only rows with
// keep bits after go-live, so they always count lower than the chain; FIX adds the rows whose keep bits say they belong.
// HOURS=1 with unix hours as arguments compares agg_chain_hourly with the blocks themselves.
import { cfg } from "../config.ts";
import { insert, rows, workload } from "../ch.ts";
import { decodeBlock, emptyRows, type RpcBlock, type RpcReceipt } from "../ingest/decode.ts";
import { loadCtx } from "../ingest/keep.ts";
import { batch, chunk } from "../promoter/history.ts";

type Tx = { block: number; tx_index: number; from: string; to: string; created: string; type: number; status: number; value: string };
type Tr = { block: number; log_index: number; batch_index?: number; from: string; to: string; standard: string };
export type Rows = { raw_txs: object[]; ev_transfers: object[]; ev_swaps: object[]; ev_relay: object[] };

/** PURE: rows each table must hold per 10-block batch, from decoded blocks (the live views' expressions). */
export function expected(h: Rows): Record<string, Map<number, number>> {
  const out: Record<string, Map<number, number>> = { idx_wallet_txs: new Map(), native_edges: new Map(), native_edges_by_src: new Map(),
    kept_transfers: new Map(), kept_transfers_by_wallet: new Map(), kept_swaps: new Map(), kept_relay: new Map() };
  const add = (t: string, block: number, n: number) => n && out[t].set(Math.floor(block / 10), (out[t].get(Math.floor(block / 10)) ?? 0) + n);
  for (const x of h.raw_txs as Tx[]) {
    if (Number(x.type) === 106) continue;
    add("idx_wallet_txs", x.block, new Set([x.from, x.to, x.created].filter(Boolean)).size);
    if (BigInt(x.value) > 0n && Number(x.status) === 1) { add("native_edges", x.block, 1); add("native_edges_by_src", x.block, 1); }
  }
  for (const x of h.ev_transfers as Tr[]) if (x.standard === "erc20") { add("kept_transfers", x.block, 1); add("kept_transfers_by_wallet", x.block, x.from === x.to ? 1 : 2); }
  for (const x of h.ev_swaps as Tr[]) add("kept_swaps", x.block, 1);
  for (const x of h.ev_relay as Tr[]) add("kept_relay", x.block, 1);
  return out;
}

const KEY: Record<string, string> = { idx_wallet_txs: "wallet, block, tx_index", native_edges: "block, tx_index, path", native_edges_by_src: "block, tx_index, path",
  kept_transfers: "token, block, log_index, batch_index", kept_transfers_by_wallet: "wallet, block, log_index, batch_index, token", kept_swaps: "block, log_index", kept_relay: "block, tx_index" };

const hex = (n: number) => ["0x" + n.toString(16)];
async function decoded(node: string, a: number, b: number, ctx: Awaited<ReturnType<typeof loadCtx>>) {
  const [bs, rs] = await Promise.all([batch<RpcBlock>(node, "eth_getBlockByNumber", a, b, (n) => [...hex(n), true]), batch<RpcReceipt[]>(node, "eth_getBlockReceipts", a, b, hex)]);
  const all = emptyRows();
  bs.forEach((x, i) => { const out = decodeBlock(x, rs[i], ctx); for (const k of Object.keys(all) as (keyof typeof all)[]) (all[k] as object[]).push(...out[k]); });
  return all;
}

const KEPT = { raw_txs: ["kept_txs", "tx_index"], raw_logs: ["kept_logs", "log_index"], ev_swaps: ["kept_swaps", "log_index"], ev_native: ["kept_native", "tx_index"], ev_relay: ["kept_relay", "tx_index"] } as const;
/** One batch's missing rows. `d`: the tables that differ. Returns what it wrote. */
async function fix(node: string, a: number, d: Record<string, unknown>, ctx: Awaited<ReturnType<typeof loadCtx>>) {
  const all = await decoded(node, a, a + 9, ctx), tag = `crash-fix:${a}:${Date.now()}`, wrote: Record<string, number> = {};
  const put = async (t: string, rs: object[], as = t) => { if (rs.length) { if (process.env.FIX === "1") await insert(t, rs, tag); wrote[as] = (wrote[as] ?? 0) + rs.length; } };
  type T = Tx & { nonce: number; time: number; hash: string; keep: number };
  const txs = (all.raw_txs as T[]).filter((x) => Number(x.type) !== 106);
  if (d.idx_wallet_txs) {
    await put("idx_wallet_txs", txs.flatMap((x) => [...new Set([x.from, x.to, x.created].filter(Boolean))].map((wallet) => ({ wallet, block: x.block, tx_index: x.tx_index }))));
    await put("agg_wallet_first", (all.raw_txs as T[]).map((x) => ({ wallet: x.from, first: [x.block, x.tx_index, x.nonce, x.time, x.hash] }))); // min(): an earlier first stays
  }
  const edges = txs.filter((x) => BigInt(x.value) > 0n && Number(x.status) === 1).map((x) => ({ dst: x.to || x.created, src: x.from, value: x.value, block: x.block, tx_index: x.tx_index, path: "", type: x.type, time: x.time }));
  if (d.native_edges) await put("native_edges", edges); // its views write native_edges_by_src and agg_native_*
  else if (d.native_edges_by_src) await put("native_edges_by_src", edges);
  if (d.kept_transfers) { // through the history pass's table: kept_transfers, kept_transfers_by_wallet, token_origin
    const have = new Set((await rows<{ k: string }>("SELECT concat(token, toString(log_index), '.', toString(batch_index), '.', toString(block)) AS k FROM kept_transfers WHERE block BETWEEN {a:UInt64} AND {b:UInt64}", { a, b: a + 9 })).map((r) => r.k));
    await put("hist_transfers", (all.ev_transfers as (Tr & { token: string })[]).filter((x) => x.standard === "erc20" && !have.has(`${x.token}${x.log_index}.${x.batch_index ?? 0}.${x.block}`)), "kept_transfers");
  }
  if (d.idx_wallet_txs || d.kept_transfers) for (const [k, [t, id]] of Object.entries(KEPT)) {
    const mine = (all[k as keyof typeof KEPT] as (Record<string, number> & { keep: number })[]).filter((x) => x.keep);
    // the ev_* tables' copies only where the transfers went too: elsewhere a row is missing for a reason (a Relay fill taken out by
    // the attribution repair, a pool that was not watched then)
    if (!mine.length || (k !== "raw_txs" && !d.kept_transfers)) continue;
    const have = new Set((await rows<{ k: string }>(`SELECT DISTINCT concat(toString(block), '.', toString(${id})) AS k FROM ${t} WHERE block BETWEEN {a:UInt64} AND {b:UInt64}`, { a, b: a + 9 })).map((r) => r.k));
    await put(t, mine.filter((x) => !have.has(`${x.block}.${x[id]}`)));
  }
  return wrote;
}

/** agg_chain_hourly's sums against the chain, for each hour (unix seconds). */
async function hours(node: string, hs: number[]) {
  const time = async (n: number) => Number((await batch<{ timestamp: string }>(node, "eth_getBlockByNumber", n, n, (x) => [...hex(x), false]))[0].timestamp);
  const tip = Number((await rows<{ b: string }>("SELECT max(block) AS b FROM ctl_cursors FINAL WHERE name = 'tip'"))[0].b);
  const first = async (t: number) => { let lo = 0, hi = tip; while (lo < hi) { const m = (lo + hi) >> 1; if (await time(m) >= t) hi = m; else lo = m + 1; } return lo; };
  const ctx = await loadCtx(cfg.launchWindowHours * 3600);
  for (const h of hs) {
    const [a, z] = [await first(h), await first(h + 3600)], s = { blocks: 0, gas_used: 0n, base_fee_sum: 0n, txs: 0, failed: 0, creates: 0, fees: 0n, new_senders: 0 };
    for (let lo = a; lo < z; lo += 40) await Promise.all([0, 10, 20, 30].map((o) => lo + o).filter((x) => x < z).map(async (x) => {
      const r = await decoded(node, x, Math.min(z - 1, x + 9), ctx);
      for (const b of r.raw_blocks as { gas_used: number; base_fee: number }[]) { s.blocks++; s.gas_used += BigInt(b.gas_used); s.base_fee_sum += BigInt(b.base_fee); }
      for (const t of r.raw_txs as (Tx & { gas_used: number; effective_gas_price: number; nonce: number })[]) {
        if (Number(t.type) === 106) continue;
        s.txs++; if (Number(t.status) === 0) s.failed++; if (t.created) s.creates++;
        s.fees += BigInt(t.gas_used) * BigInt(t.effective_gas_price);
        if (Number(t.nonce) === 0 && [0, 1, 2, 4].includes(Number(t.type))) s.new_senders++;
      }
    }));
    const [had] = await rows<Record<string, string>>(`SELECT ${Object.keys(s).map((k) => `toString(sum(${k})) AS s_${k}`).join(", ")} FROM agg_chain_hourly WHERE hour = toDateTime({h:UInt32})`, { h });
    console.log(JSON.stringify({ hour: h, from: a, to: z - 1, add: Object.fromEntries(Object.entries(s).map(([k, v]) => [k, (BigInt(v) - BigInt(had[`s_${k}`])).toString()])), chain: Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v.toString()])) }));
  }
}

if (import.meta.main) await workload.run("bulk/slow", async () => {
  if (process.env.HOURS === "1") { await hours(process.env.NITRO_HTTP!, process.argv.slice(2).map(Number)); process.exit(0); }
  const ctx = process.env.FIX ? await loadCtx(cfg.launchWindowHours * 3600) : null;
  const node = process.env.NITRO_HTTP!, PAR = Number(process.env.PAR ?? 4), STEP = 1000;
  const ranges = process.argv.slice(2).map((r) => r.split("-").map(Number)).map(([a, b]) => [a - (a % 10), b - (b % 10) + 9]);
  const where = ranges.map(([a, b]) => `block BETWEEN ${a} AND ${b}`).join(" OR ");
  const have: Record<string, Map<number, number>> = {};
  for (const [t, key] of Object.entries(KEY)) { // one table at a time: each is a scan of its block column
    const extra = t === "kept_transfers" ? "AND standard = 'erc20'" : t.startsWith("native_edges") ? "AND path = ''" : "";
    have[t] = new Map((await rows<{ b: string; n: string }>(`SELECT intDiv(block, 10) AS b, count() AS n FROM (SELECT DISTINCT ${key} FROM ${t} WHERE (${where}) ${extra}) GROUP BY b SETTINGS max_threads = 3`)).map((r) => [Number(r.b), Number(r.n)]));
  }
  console.error("stored counts read; decoding");
  let done = 0; const bad: Record<string, number> = {};
  for (const [a, b] of ranges) for (let lo = a; lo <= b; lo += STEP) {
    const read = (k = 1): ReturnType<typeof chunk> => chunk(node, lo, Math.min(b, lo + STEP - 1), PAR).catch((e: Error) => {
      if (k === 5) throw e;
      console.error(`${lo}: ${e.message}, again`);
      return new Promise((r) => setTimeout(r, 10_000)).then(() => read(k + 1)); });
    const want = expected(await read());
    for (let k = lo / 10; k <= Math.floor(Math.min(b, lo + STEP - 1) / 10); k++) {
      const d = Object.fromEntries(Object.keys(KEY).map((t) => [t, [have[t].get(k) ?? 0, want[t].get(k) ?? 0]]).filter(([, [h, w]]) => h !== w) as [string, number[]][]);
      if (Object.keys(d).length) { console.log(JSON.stringify({ batch: k * 10, ...d })); for (const t of Object.keys(d)) bad[t] = (bad[t] ?? 0) + 1;
        if (ctx) console.log(JSON.stringify({ batch: k * 10, wrote: await fix(node, k * 10, d, ctx) })); }
    }
    if ((done += STEP) % 20_000 === 0) console.error(`${done} blocks`, bad);
  }
  console.error("done", done, bad);
  process.exit(0);
});
