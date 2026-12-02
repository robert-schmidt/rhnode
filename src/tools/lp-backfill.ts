// One-off (2026-12-02, migration 046): lp_events below the first block ingest wrote, back to genesis, from our node.
// Newest first, CHUNK blocks a getLogs on the LP topics (0.23-1.74 s per 10K blocks on Nitro, 2026-12-02; ~4 h in all),
// decoded by lpRows as ingest does. After each chunk ctl_cursors 'lp' = its low block: the API reads it as
// "complete from". Waits while ingest or the tracer trails our node by > MAX_LAG blocks. Idempotent per chunk (dedup
// token); a restart resumes from the cursor. `node src/tools/lp-backfill.ts` (NITRO_HTTP: our node); exits at genesis.
import { ch, insert, rows } from "../ch.ts";
import { LP_TOPICS, lpRows, type LpLog } from "../lp.ts";
import type { RpcLog } from "../ingest/decode.ts";

const NODE = process.env.NITRO_HTTP;
const MAX_LAG = 20;
let chunk = 10_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(NODE!, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(120_000) });
  const j = (await res.json()) as { result?: T; error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result as T;
}

/** PURE. getLogs output → lp_events rows, one tx at a time in log order (an NPM event pairs within its tx). */
export function toRows(logs: (RpcLog & { blockTimestamp?: string })[]) {
  const txs = new Map<string, typeof logs>();
  for (const l of logs) txs.set(l.transactionHash, [...(txs.get(l.transactionHash) ?? []), l]);
  return [...txs.values()].flatMap((ls) => {
    const lp: LpLog[] = ls.map((l) => ({ address: l.address.toLowerCase(), topics: l.topics.map((t) => t.toLowerCase()), data: l.data.toLowerCase(), log_index: Number(l.logIndex) }))
      .sort((a, b) => a.log_index - b.log_index);
    const time = Number(ls[0].blockTimestamp ?? 0);
    if (!time) throw new Error(`no blockTimestamp for ${ls[0].transactionHash}`);
    return lpRows(lp, Number(ls[0].blockNumber), ls[0].transactionHash.toLowerCase()).map((r) => ({ ...r, time, sign: 1 }));
  });
}

async function lag(): Promise<number> {
  const head = Number(await rpc<string>("eth_blockNumber", []));
  const [t] = await rows<{ b: string }>("SELECT min(block) AS b FROM ctl_cursors FINAL WHERE name IN ('tip', 'trace')");
  return head - Number(t.b);
}

if (import.meta.main) {
  if (!NODE) throw new Error("NITRO_HTTP (our own node) is required");
  const [c] = await rows<{ n: string; c: string; m: string }>(`SELECT (SELECT count() FROM ctl_cursors FINAL WHERE name = 'lp') AS n,
    (SELECT max(block) FROM ctl_cursors FINAL WHERE name = 'lp') AS c, (SELECT min(block) FROM lp_events) AS m`);
  if (Number(c.n) && !Number(c.c)) { console.log("[lp-backfill] already at genesis"); process.exit(0); }
  let floor = Number(c.n) ? Number(c.c) : Number(c.m);
  if (!floor) throw new Error("lp_events is empty: deploy migration 046 and let ingest write some first");
  console.log(`[lp-backfill] from ${floor - 1} down to genesis, ${chunk} blocks a chunk`);
  let n = 0, t0 = Date.now();
  while (floor > 0) {
    const lo = Math.max(0, floor - chunk), hi = floor - 1;
    try {
      if ((await lag()) > MAX_LAG) { await sleep(10_000); continue; } // in the try: a Nitro restart (heal.sh) is a wait, not an exit
      const logs = await rpc<RpcLog[]>("eth_getLogs", [{ fromBlock: "0x" + lo.toString(16), toBlock: "0x" + hi.toString(16), topics: [LP_TOPICS] }]);
      const rs = toRows(logs);
      await insert("lp_events", rs, `lp-backfill:${lo}-${hi}`);
      await ch.insert({ table: "ctl_cursors", values: [{ name: "lp", block: lo, hash: "", version: Date.now() }], format: "JSONEachRow" });
      floor = lo;
      n += rs.length;
      if (lo % 1_000_000 < chunk) console.log(JSON.stringify({ at: new Date().toISOString(), lp: lo, rows: n, chunk, bps: Math.round((hi - lo + 1) / ((Date.now() - t0) / 1000)) }));
      t0 = Date.now();
    } catch (e) {
      chunk = Math.max(500, chunk >> 1); // a range too big for one answer: smaller chunks from here
      console.warn(`[lp-backfill] ${lo}-${hi}: ${(e as Error).message}; chunk ${chunk}`);
      await sleep(5_000);
    }
  }
  console.log(`[lp-backfill] reached genesis: ${n} rows`);
  await ch.close();
}
