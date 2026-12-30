// Fill the blocks the tip tracer missed (ctl_trace_gaps) from a free archive node (2026-12-30). Our own node keeps ~1,200
// blocks of state, so it can't trace them again; https://robinhood.drpc.org answers debug_traceBlockByHash for any block
// without a key (240 blocks we had: all 16,311 rows identical, 2026-12-29). 4 blocks/s was never refused, bursts are.
// Each block is asked for by OUR hash and checked against OUR block and receipts (checkBlock) before anything is stored.
// What traces feed forever is written directly, with the live views' rules (migrations 024, 025, 026, 048, 049): creations,
// contracts, curve_payouts, fan-outs (from FANOUTS_FROM, where that table starts). Blocks still inside raw_traces' window
// go there too, so /v1/tx/{hash}/trace has them. Every target replaces by key, so a rerun writes the same rows again; a gap
// leaves ctl_trace_gaps only once all of it is stored.
// `node src/tools/trace-fill.ts [FROM-TO …]` (default: every gap, newest first). DRY=1 stores nothing. COMPARE=1 (with
// ranges we did trace) compares what it derives with what is stored. GAPS=n: only the n newest. RPS=4, TRACE_SRC, TRACE_CHECK (a second source, 1 block in 50).
import { cfg } from "../config.ts";
import { ch, insert, rows, workload } from "../ch.ts";
import { upstream } from "../chain/upstream.ts";
import { flatten, type TraceRow } from "../ingest/traces.ts";
import { batch } from "../promoter/history.ts";
import { writeContracts } from "../projector/contracts.ts";

const SRC = process.env.TRACE_SRC ?? "https://robinhood.drpc.org", CHECK = process.env.TRACE_CHECK ?? "https://robinhood.api.pocket.network";
const RPS = Number(process.env.RPS ?? 4), DRY = process.env.DRY === "1", COMPARE = process.env.COMPARE === "1", CHUNK = 100;
const FANOUTS_FROM = 125_973_565; // the first block in fanout_edges (2026-11-29): that table has nothing older on purpose
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lc = (s: string | null | undefined) => (s ?? "").toLowerCase();

type Frame = Parameters<typeof flatten>[4] & { gasUsed?: string };
export type Traced = { txHash: string; result?: Frame; error?: string }[];
export type Block = { hash: string; number: string; timestamp: string; transactions: { hash: string; from: string; to: string | null; value: string; type: string }[] };
export type Receipt = { transactionHash: string; status: string; contractAddress: string | null };

/** PURE. Why a trace is not of our block; null when it is. By our hash, our txs in order, and for each our sender, target,
 *  value and outcome. */
export function checkBlock(b: Block, rs: Receipt[], t: Traced): string | null {
  if (t.length !== b.transactions.length || rs.length !== b.transactions.length) return `${t.length} traces, ${rs.length} receipts, ${b.transactions.length} txs`;
  for (let i = 0; i < t.length; i++) {
    const x = b.transactions[i], r = t[i].result, rc = rs[i];
    if (lc(t[i].txHash) !== lc(x.hash) || lc(rc.transactionHash) !== lc(x.hash)) return `tx ${i}: ${t[i].txHash} is not ${x.hash}`;
    if (!r) return `tx ${i}: no trace (${t[i].error ?? "empty"})`;
    if (Number(x.type) >= 100) continue; // Arbitrum's own tx types (deposits, retryables, ArbOS): traced with other senders and values
    if (lc(r.from) !== lc(x.from)) return `tx ${i}: from ${r.from}, ours ${x.from}`;
    if (lc(r.to) !== lc(x.to ?? rc.contractAddress) && !(x.to === null && r.error)) return `tx ${i}: to ${r.to}, ours ${x.to ?? rc.contractAddress}`;
    if (BigInt(r.value ?? "0x0") !== BigInt(x.value)) return `tx ${i}: value ${r.value}, ours ${x.value}`;
    if (!!r.error !== (Number(rc.status) === 0)) return `tx ${i}: error '${r.error ?? ""}', our status ${rc.status}`;
  }
  return null;
}

export type Creation = { created: string; creator: string; type: string; block: number; tx_hash: string; time: number; signer: string };
export type Payout = { curve: string; block: number; tx_index: number; idx: number; tx_hash: string; time: number; recipient: string; amount: string };
export type Fanout = { dst: string; src: string; tx_hash: string; block: number; tx_index: number; value: string; n: number; time: number; caller: string };

/** PURE. What one tx's frames (in call order) leave behind. A failed tx leaves nothing: callTracer reports the calls inside a
 *  reverted tx without an error of their own, so the depth-0 frame decides. The same goes for a reverted inner call's children. */
export function derive(fs: TraceRow[], curves: Set<string>): { creations: Creation[]; payouts: Payout[]; fanouts: Fanout[] } {
  const out = { creations: [] as Creation[], payouts: [] as Payout[], fanouts: [] as Fanout[] };
  if (!fs.length || fs[0].error) return out;
  const signer = fs[0].from, sends = new Map<string, Map<string, bigint>>();
  for (const f of fs) {
    if (f.error) continue;
    if ((f.type === "CREATE" || f.type === "CREATE2") && f.to.length === 42) out.creations.push({ created: f.to, creator: f.from, type: f.type, block: f.block, tx_hash: f.tx_hash, time: f.time, signer });
    if (f.value === "0") continue;
    if (curves.has(f.from)) out.payouts.push({ curve: f.from, block: f.block, tx_index: f.tx_index, idx: f.idx, tx_hash: f.tx_hash, time: f.time, recipient: f.to, amount: f.value });
    if (f.depth > 0 && f.type === "CALL" && f.to && f.to !== f.from) {
      const m = sends.get(f.from) ?? sends.set(f.from, new Map()).get(f.from)!;
      m.set(f.to, (m.get(f.to) ?? 0n) + BigInt(f.value));
    }
  }
  for (const [src, m] of sends) if (m.size >= 5) for (const [dst, v] of m)
    out.fanouts.push({ dst, src, tx_hash: fs[0].tx_hash, block: fs[0].block, tx_index: fs[0].tx_index, value: v.toString(), n: m.size, time: fs[0].time, caller: signer });
  return out;
}

let next = 0, wait = 0, refused = 0;
/** One block's traces, at RPS a second over all callers; a refusal slows everybody down. */
async function traceOf(url: string, method: string, param: string, tries = 12): Promise<Traced> {
  for (let k = 1; ; k++) {
    const at = Math.max(Date.now(), next) + wait; next = at + 1000 / RPS;
    await sleep(at - Date.now());
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [param, { tracer: "callTracer" }] }) });
      const j = (await r.json()) as { result?: Traced; error?: { message: string } };
      if (!j.result) throw new Error(j.error?.message ?? `HTTP ${r.status}`);
      wait = 0;
      return j.result;
    } catch (e) {
      refused++;
      if (k >= tries) throw new Error(`${new URL(url).host}: ${(e as Error).message}`);
      wait = 0; next = Math.max(next, Date.now() + Math.min(60_000, 2_000 * 2 ** (k - 1)));
    }
  }
}

if (import.meta.main) await workload.run("bulk/slow", async () => {
  const node = process.env.NITRO_HTTP, up = upstream(cfg.upstreamHttp);
  if (!node) throw new Error("NITRO_HTTP (our own node) is required");
  const args = process.argv.slice(2).map((r) => r.split("-").map(Number) as [number, number]);
  const gaps = args.length ? args : (await rows<{ a: string; b: string }>("SELECT from_block AS a, to_block AS b FROM ctl_trace_gaps FINAL ORDER BY a DESC LIMIT {n:UInt32}", { n: Number(process.env.GAPS ?? 100_000) })).map((g) => [Number(g.a), Number(g.b)] as [number, number]);
  const total = gaps.reduce((n, [a, b]) => n + b - a + 1, 0), curves = new Set((await rows<{ c: string }>("SELECT DISTINCT toString(curve) AS c FROM token_markets FINAL WHERE curve != ''")).map((r) => r.c));
  // ETH/USD per hour from the trades kept forever (ev_prices holds 14 days)
  const eth = new Map((await rows<{ h: number; p: number }>("SELECT toUnixTimestamp(toStartOfHour(time)) AS h, median(usd / eth) AS p FROM kept_trades WHERE eth > 0.001 AND usd > 0 AND time >= '2026-10-31' GROUP BY h")).map((r) => [Number(r.h), Number(r.p)]));
  const ttl = Date.now() / 1000 - (Number(process.env.RAW_TTL_DAYS ?? 14) - 1) * 86_400;
  console.log(`${gaps.length} ranges, ${total} blocks from ${new URL(SRC).host} at ${RPS}/s; ${curves.size} curves, ${eth.size} hours of ETH/USD${DRY ? "; DRY" : ""}${COMPARE ? "; COMPARE" : ""}`);
  const sum = { blocks: 0, frames: 0, creations: 0, contracts: 0, upgraded: 0, payouts: 0, fanouts: 0, second: 0 }, t0 = Date.now();
  for (const [from, to] of gaps) {
    let failed = 0;
    for (let lo = from; lo <= to; lo += CHUNK) {
      const hi = Math.min(to, lo + CHUNK - 1), frames: TraceRow[] = [], D = { creations: [] as Creation[], payouts: [] as Payout[], fanouts: [] as Fanout[] };
      const parts = Array.from({ length: Math.ceil((hi - lo + 1) / 10) }, (_, i) => lo + i * 10);
      for (const a of parts) {
        const b = Math.min(hi, a + 9);
        const [bs, rs] = await Promise.all([batch<Block>(node, "eth_getBlockByNumber", a, b, (n) => ["0x" + n.toString(16), true]), batch<Receipt[]>(node, "eth_getBlockReceipts", a, b, (n) => ["0x" + n.toString(16)])]);
        await Promise.all(bs.map(async (blk, i) => {
          const n = a + i;
          let why: string | null = "", t: Traced = [];
          for (let k = 0; k < 3 && why !== null; k++) why = await traceOf(SRC, "debug_traceBlockByHash", blk.hash).then((x) => checkBlock(blk, rs[i], t = x), (e: Error) => e.message);
          if (why !== null) { failed++; console.warn(`block ${n} left out: ${why}`); return; }
          const time = Number(blk.timestamp), fs = t.map((x, tx) => flatten(n, time, tx, lc(x.txHash), x.result!));
          if (n % 50 === 0) { // a second, independent source agrees frame by frame, when it answers
            const u = await traceOf(CHECK, "debug_traceBlockByNumber", blk.number, 3).catch(() => null);
            if (u) { sum.second++; if (JSON.stringify(u.map((x, tx) => flatten(n, time, tx, lc(x.txHash), x.result!))) !== JSON.stringify(fs)) { failed++; console.warn(`block ${n} left out: ${new URL(CHECK).host} disagrees`); return; } }
          }
          for (const f of fs) { const d = derive(f, curves); D.creations.push(...d.creations); D.payouts.push(...d.payouts); D.fanouts.push(...d.fanouts); }
          frames.push(...fs.flat()); sum.blocks++;
        }));
      }
      frames.sort((x, y) => x.block - y.block || x.tx_index - y.tx_index || x.idx - y.idx);
      if (hi < FANOUTS_FROM) D.fanouts = [];
      // sells: in the payout's tx a token of the curve went into it
      const cs = [...new Set(D.payouts.map((p) => p.curve))], sells = new Set(cs.length ? (await rows<{ k: string }>(
        `SELECT DISTINCT concat(tx_hash, \`to\`) AS k FROM kept_transfers WHERE (token, \`to\`) IN (SELECT token, curve FROM token_markets FINAL WHERE curve IN {c:Array(String)})
         AND token IN (SELECT token FROM token_markets FINAL WHERE curve IN {c:Array(String)}) AND block BETWEEN {lo:UInt64} AND {hi:UInt64}`, { c: cs, lo, hi })).map((r) => r.k) : []);
      const payouts = D.payouts.map((p) => { const e = eth.get(p.time - (p.time % 3600)); return { ...p, asset: "eth", usd: e ? (Number(p.amount) / 1e18) * e : null, seller: sells.has(p.tx_hash + p.curve) ? 1 : 0, source: "trace" }; });
      const creations = D.creations.map(({ signer, ...c }) => ({ ...c, code_hash: "", implementation: "", checked: 0, version: 0 }));
      sum.frames += frames.length; sum.creations += creations.length; sum.payouts += payouts.length; sum.fanouts += D.fanouts.length;
      if (COMPARE) { await compare(lo, hi, frames, creations, payouts, D.fanouts); continue; }
      if (DRY) continue;
      const tag = `fill:${lo}-${hi}:${Date.now()}`;
      if (frames.length && frames[0].time > ttl) {
        const have = new Set((await rows<{ b: string }>("SELECT DISTINCT block AS b FROM raw_traces WHERE block BETWEEN {lo:UInt64} AND {hi:UInt64}", { lo, hi })).map((r) => Number(r.b)));
        await insert("raw_traces", frames.filter((f) => !have.has(f.block)), tag); // a plain MergeTree: never the same block twice
      }
      await insert("creations", creations, tag);
      await insert("curve_payouts", payouts, tag);
      await insert("fanout_edges", D.fanouts, tag);
      const by = new Map(D.creations.map((c) => [c.created, c]));
      if (by.size) {
        const known = await rows<Record<string, unknown> & { address: string; created: number; version: string }>("SELECT * FROM contracts FINAL WHERE address IN {a:Array(String)}", { a: [...by.keys()] });
        const facts = (c: Creation) => ({ block: String(c.block), time: c.time, tx_hash: c.tx_hash, deployer: c.signer, factory: c.creator === c.signer ? "" : c.creator });
        const older = known.filter((k) => k.created === 0).map((k) => ({ ...k, ...facts(by.get(k.address)!), created: 1, version: String(BigInt(k.version) + 1n) }));
        await insert("contracts", older, tag);
        for (const k of known) by.delete(k.address);
        sum.upgraded += older.length;
        if (by.size) sum.contracts += await writeContracts(up, [...by.values()].map((c) => ({ address: c.created, created: 1, ...facts(c) })));
      }
    }
    if (!DRY && !COMPARE && !args.length && !failed) await ch.command({ query: "DELETE FROM ctl_trace_gaps WHERE from_block = {from:UInt64} AND to_block = {to:UInt64}", query_params: { from, to } });
    const s = (Date.now() - t0) / 1000;
    console.log(JSON.stringify({ at: new Date().toISOString(), range: `${from}-${to}`, failed, ...sum, refused, bps: +(sum.blocks / s).toFixed(2), left_h: +(((total - sum.blocks) / (sum.blocks / s)) / 3600).toFixed(1) }));
  }
  process.exit(0);
});

/** What the tip tracer stored for these blocks against what this tool derives from the source. */
async function compare(lo: number, hi: number, frames: TraceRow[], creations: object[], payouts: object[], fanouts: object[]) {
  const q = { lo, hi }, B = "block BETWEEN {lo:UInt64} AND {hi:UInt64}";
  const side = (mine: object[], theirs: object[], key: (r: any) => string) => { const a = new Set(mine.map(key)), b = new Set(theirs.map(key));
    return { mine: a.size, stored: b.size, only_mine: [...a].filter((k) => !b.has(k)).slice(0, 3), only_stored: [...b].filter((k) => !a.has(k)).slice(0, 3) }; };
  const usd = (r: { usd: number | null }) => (r.usd === null ? "null" : "usd");
  console.log(JSON.stringify({ range: `${lo}-${hi}`,
    frames: side(frames, await rows("SELECT block, tx_index, idx, type, `from`, `to`, toString(value) AS value, selector, error FROM raw_traces WHERE " + B, q), (r) => [r.block, r.tx_index, r.idx, r.type, r.from, r.to, r.value, r.selector, r.error].join()),
    creations: side(creations, await rows("SELECT created, creator, type, block FROM creations FINAL WHERE " + B, q), (r) => [r.created, r.creator, r.type, r.block].join()),
    payouts: side(payouts, await rows("SELECT curve, block, tx_index, idx, recipient, toString(amount) AS amount, seller, usd FROM curve_payouts FINAL WHERE source = 'trace' AND " + B, q), (r) => [r.curve, r.block, r.tx_index, r.idx, r.recipient, r.amount, r.seller, usd(r)].join()),
    fanouts: side(fanouts, await rows("SELECT dst, src, tx_hash, toString(value) AS value, n, caller FROM fanout_edges FINAL WHERE " + B, q), (r) => [r.dst, r.src, r.tx_hash, r.value, r.n, r.caller].join()) }));
}
