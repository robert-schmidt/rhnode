// JSON-RPC over an ordered list of endpoints, each with its own rate budget (token bucket,
// 1 s burst). A failing endpoint backs off exponentially; a `null` result (an endpoint that
// lags the head and doesn't have the block yet) only rests it briefly. Never logs a URL, only
// its host: a URL can carry a key.
import type { Upstream } from "../config.ts";
import { isNitro, nitro, nitroSynced, watchNitro } from "./nitro.ts";

type Ep = { host: string; url: string; rps: number; downUntil: number; fails: number; ok: number; err: number; nulls: number };

export class RpcError extends Error {
  host: string;
  code?: number;
  constructor(host: string, msg: string, code?: number) { super(`${host}: ${msg}`); this.host = host; this.code = code; }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `ordered`: always the first endpoint that is up (failover), instead of spreading calls round-robin. A list with our
 *  node in it is always ordered, and the node is skipped while it isn't synced (src/chain/nitro.ts), except for a call
 *  whose first param is a block number it already has: after the 2026-11-02 power-off (69K blocks), ingest read every
 *  block from the official RPC at ~1,000 a minute while Nitro, already past it, sat idle.
 *  `budget`: where the rate budgets live, two numbers an endpoint in list order (tokens, when they were counted). A process
 *  that runs several threads gives each the same shared memory (a Float64Array on a SharedArrayBuffer), so together they
 *  spend one budget per endpoint instead of one each. ponytail: read-then-write, not atomic: two threads can take the
 *  same last token (one call over).
 *  `maxInflight`/`inflight`: a concurrency cap on the node endpoint only (rps alone doesn't limit how many calls are
 *  in flight at once - a generous budget like the node's 1000 rps lets a whole burst through together, and each one
 *  then competes for the node's own CPU; see cfg.nodeMaxInflight). `inflight` is shared the same way as `budget`.
 *  `reservedCap`/`reservedInflight`/`priorityKey`: a slice of `maxInflight` set aside for one caller (cfg.nodeReservedKey),
 *  so a burst from every other key - everyone shares what's left, `maxInflight - reservedCap` - can never starve it out.
 *  The priority caller spends its reserved slots first and only competes for the general ones past that; nobody else
 *  ever touches the reserved slots. `who` (the caller's API key, from main.ts) is optional: calls with none run general. */
export function upstream(list: Upstream[], opts: { timeoutMs?: number; attempts?: number; ordered?: boolean; budget?: Float64Array; maxInflight?: number; inflight?: Int32Array; reservedCap?: number; reservedInflight?: Int32Array; priorityKey?: string } = {}) {
  if (!list.length) throw new Error("no upstream endpoints");
  const eps: Ep[] = list.map(({ url, rps }) => ({ host: new URL(url).host, url, rps, downUntil: 0, fails: 0, ok: 0, err: 0, nulls: 0 }));
  const b = opts.budget ?? new Float64Array(list.length * 2);
  eps.forEach((e, k) => { if (!b[2 * k + 1]) { b[2 * k] = e.rps; b[2 * k + 1] = Date.now(); } }); // full, unless another thread already runs it
  const inflight = opts.inflight ?? new Int32Array(1); // the general pool
  const reservedInflight = opts.reservedInflight ?? new Int32Array(1); // priorityKey only
  const maxInflight = opts.maxInflight ?? Infinity;
  const reservedCap = opts.reservedCap ?? 0;
  const generalCap = maxInflight - reservedCap;
  const node = list.find((u) => isNitro(u.url));
  if (node) { watchNitro(node.url); opts = { ...opts, ordered: true }; }
  const isNode = (e: Ep) => node !== undefined && e.url === node.url;
  const isPriority = (who?: string) => opts.priorityKey !== undefined && who === opts.priorityKey;
  type Pool = "reserved" | "general" | "na" | null;
  // blk: the block a call reads (a hash parses past any head, so it never counts). eps.length <= 1: no fallback to
  // fail over to, so the only endpoint is never turned away (not synced, not capped).
  const admitPool = (e: Ep, blk: number, who?: string): Pool => {
    if (!isNode(e)) return "na";
    if (eps.length <= 1) return "general";
    if (!nitroSynced() && !(blk <= (nitro.head ?? -1))) return null;
    if (isPriority(who) && Atomics.load(reservedInflight, 0) < reservedCap) return "reserved";
    return Atomics.load(inflight, 0) < generalCap ? "general" : null;
  };
  const grant = (pool: Pool) => { if (pool === "reserved") Atomics.add(reservedInflight, 0, 1); else if (pool === "general") Atomics.add(inflight, 0, 1); };
  /** Released in a `finally` so a thrown or returned result both free the slot it was granted from. */
  const release = (pool: Pool) => { if (pool === "reserved") Atomics.sub(reservedInflight, 0, 1); else if (pool === "general") Atomics.sub(inflight, 0, 1); };
  const attempts = opts.attempts ?? 30;
  let rr = 0;
  let id = 0;

  async function take(blk = Infinity, who?: string): Promise<{ e: Ep; pool: Pool }> {
    for (;;) {
      const now = Date.now();
      for (let i = 0; i < eps.length; i++) {
        const k = ((opts.ordered ? 0 : rr) + i) % eps.length, e = eps[k];
        const since = b[2 * k + 1];
        b[2 * k + 1] = now;
        b[2 * k] = Math.min(e.rps, b[2 * k] + (Math.max(0, now - since) / 1000) * e.rps);
        const pool = admitPool(e, blk, who);
        if (e.downUntil <= now && b[2 * k] >= 1 && pool) {
          b[2 * k] -= 1;
          rr = (rr + i + 1) % eps.length;
          grant(pool);
          return { e, pool };
        }
      }
      await sleep(15);
    }
  }

  /** A result, retried across endpoints. `null` counts as "not there yet". */
  async function call<T>(method: string, params: unknown[], who?: string): Promise<T> {
    let last: unknown;
    const blk = typeof params[0] === "string" && /^0x[0-9a-f]+$/i.test(params[0]) ? Number(params[0]) : Infinity;
    for (let a = 0; a < attempts; a++) {
      const { e, pool } = await take(blk, who);
      try {
        const res = await fetch(e.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
        });
        if (!res.ok) throw new RpcError(e.host, `HTTP ${res.status}`, res.status);
        const j = (await res.json()) as { result?: T; error?: { code: number; message: string } };
        if (j.error) throw new RpcError(e.host, `${method}: ${j.error.message}`, j.error.code);
        if (j.result == null) {
          e.nulls++;
          e.downUntil = Date.now() + 300;
          last = new RpcError(e.host, `${method}: null result`);
          continue;
        }
        e.ok++;
        e.fails = 0;
        return j.result;
      } catch (err) {
        e.err++;
        e.fails++;
        e.downUntil = Date.now() + Math.min(60_000, 250 * 2 ** e.fails);
        last = err instanceof RpcError ? err : new RpcError(e.host, `${method}: ${(err as Error).message}`);
      } finally {
        release(pool);
      }
    }
    throw last;
  }

  /** Proxy one JSON-RPC call as-is: the first endpoint that answers with a JSON-RPC response wins, errors included
   *  (a revert or "not found" is an answer). Only transport failures and rate/range limits move on to the next endpoint.
   *  With our node in the list only its `null` is final: a public endpoint a few blocks behind answers null for a tx the
   *  stream already showed (a launch tx read while the node was capped or restarting, 2026-12-18), so that one rests
   *  briefly and the call tries on, the node first; null only once every attempt said so. */
  async function forward(method: string, params: unknown[], who?: string): Promise<RpcReply> {
    let last: unknown, nul: RpcReply | null = null;
    for (let a = 0; a < Math.min(attempts, eps.length * 2); a++) {
      const { e, pool } = await take(Infinity, who);
      try {
        const res = await fetch(e.url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
        });
        if (!res.ok) throw new RpcError(e.host, `HTTP ${res.status}`, res.status);
        const j = (await res.json()) as RpcReply;
        if (j.error && LIMITED.test(j.error.message ?? "")) throw new RpcError(e.host, `${method}: ${j.error.message}`, j.error.code);
        if (node && !isNode(e) && !j.error && j.result == null) { e.nulls++; e.downUntil = Date.now() + 300; nul = { result: null }; continue; }
        e.ok++;
        e.fails = 0;
        return j.error ? { error: j.error } : { result: j.result ?? null };
      } catch (err) {
        e.err++;
        e.fails++;
        e.downUntil = Date.now() + Math.min(60_000, 250 * 2 ** e.fails);
        last = err;
      } finally {
        release(pool);
      }
    }
    if (nul) return nul;
    throw last;
  }

  let headSeen = 0;
  return {
    call,
    forward,
    /** Highest head any endpoint reported (they lag each other by a few blocks). */
    async head(): Promise<number> {
      headSeen = Math.max(headSeen, Number(await call<string>("eth_blockNumber", [])));
      return headSeen;
    },
    stats: () => eps.map(({ host, ok, err, nulls, fails }) => ({ host, ok, err, nulls, down: fails > 0 })),
    nodeInflight: () => Atomics.load(inflight, 0) + Atomics.load(reservedInflight, 0),
    nodeReserved: () => Atomics.load(reservedInflight, 0),
  };
}
export type Client = ReturnType<typeof upstream>;
export type RpcReply = { result?: unknown; error?: { code: number; message: string; data?: unknown } };
/** Endpoint-side limits (rate, block range, result count, overload): another endpoint may well answer. */
const LIMITED = /rate|limit|too many|exceed|capacity|busy|timeout|range|try again/i;
