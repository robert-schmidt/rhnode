// L1 (Ethereum) JSON-RPC for Nitro's parent-chain reads, on the compose network only. Two reasons it exists: Nitro
// logs its L1 URL at startup, and a keyed URL (e.g. PublicNode's token in the path) must never reach a log; and Nitro
// takes one L1 URL, so a failing provider would stall it. Uses the first of L1_HTTP ("url|rps,…") that is up and fails
// over to the next on errors and limits. Logs hosts only.
// L1_LOCAL (e.g. http://l1geth:8545) is our own L1 node: asked first while it is at the head (./chain/l1.ts), and any
// failure there falls through to the L1_HTTP list, so the public endpoints stay as the failover.
// L1_BEACONS (urls in order, our own first) answers Nitro's beacon GETs when its beacon URL points here: a beacon that
// errors, or answers with blobs missing, is passed over (./chain/l1.ts beaconGet).
import http from "node:http";
import { parseUpstreams } from "./config.ts";
import { upstream, type RpcReply } from "./chain/upstream.ts";
import { beaconGet, l1, l1Step } from "./chain/l1.ts";

const list = parseUpstreams(process.env.L1_HTTP || "https://eth.drpc.org|20");
const up = upstream(list, { attempts: 6, timeoutMs: 20_000, ordered: true }); // one provider's view of L1 at a time
type Req = { id?: unknown; method?: string; params?: unknown[] };

const local = process.env.L1_LOCAL || "";
const stat = { ok: 0, err: 0 };
/** One call to our own node. Throws on anything but a JSON-RPC answer (an error from the node is an answer). */
async function own(method: string, params: unknown[], timeoutMs = 20_000): Promise<RpcReply> {
  const res = await fetch(local, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = (await res.json()) as RpcReply;
  return j.error ? { error: j.error } : { result: j.result ?? null };
}
async function probe() {
  const [n, ref] = await Promise.allSettled([own("eth_blockNumber", [], 3_000).then((r) => Number(r.result)), up.head()]);
  l1Step(n.status === "fulfilled" && n.value >= 0 ? n.value : null, ref.status === "fulfilled" ? ref.value : null, Date.now());
}
if (local) { void probe(); setInterval(probe, 10_000); }

async function one(r: Req) {
  const params = Array.isArray(r.params) ? r.params : [];
  if (local && l1.on) {
    try {
      const a = await own(String(r.method), params);
      stat.ok++;
      return { jsonrpc: "2.0", id: r.id ?? null, ...a };
    } catch { stat.err++; } // the public endpoints answer this one; the probe decides whether our node stays on
  }
  try {
    return { jsonrpc: "2.0", id: r.id ?? null, ...(await up.forward(String(r.method), params)) };
  } catch (e) {
    return { jsonrpc: "2.0", id: r.id ?? null, error: { code: -32603, message: (e as Error).message } };
  }
}

const beacons = (process.env.L1_BEACONS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
const bstat = beacons.map((u) => ({ host: new URL(u).host, ok: 0, miss: 0 }));

http.createServer(async (req, res) => {
  if (req.method === "GET") {
    const r = await beaconGet(beacons, req.url ?? "/", bstat);
    res.writeHead(r.status, { "content-type": "application/json", "content-length": Buffer.byteLength(r.body) });
    return void res.end(r.body);
  }
  let s = "";
  for await (const c of req) s += c;
  let out: unknown;
  try {
    const j = JSON.parse(s) as Req | Req[];
    out = Array.isArray(j) ? await Promise.all(j.map(one)) : await one(j);
  } catch {
    out = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } };
  }
  const body = JSON.stringify(out);
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}).listen(8545, () => console.log(`[l1proxy] :8545 → ${[...(local ? [local] : []), ...list.map((u) => u.url)].map((u) => new URL(u).host).join(", ")}`));

setInterval(() => console.log(JSON.stringify({ l1: up.stats(), ...(local ? { own: { on: l1.on, behind: l1.behind, ...stat } } : {}), ...(beacons.length ? { beacons: bstat } : {}) })), 600_000);
