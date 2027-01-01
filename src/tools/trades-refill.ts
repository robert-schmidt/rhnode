// Stored trades brought to today's rules (2027-01-01): a market maker's part of a split trade, and the second coin of a two-coin
// swap; later that day the worth of coins that only passed through a wallet (lowered), operated wallets and makers' fills (added).
// The blocks whose raw rows are still here (RAW_TTL_DAYS) are derived again with the projector's own tradesIn and compared
// with ev_trades; trades worth more or less now by over 1%, and trades that were missing, are written. A correction is the old row with
// sign -1 (keep 0) and the new one, as in relay-zero-fix.ts: agg_wallet_token takes the difference, kept_trades the last row.
// A stored trade that the derivation doesn't give (its swaps had no price: tradesIn isn't told of those) is left alone; so are
// Relay fills. Running it again finds nothing to do.
// --skip leaves a token's trades alone: wstO was worth $0.84 as the other coin, carried a day from one thin trade, when its own
// pools said $0.25-0.43 (2026-12-23; the other coins agreed with their own pools, 99% of $139M).
// `node src/tools/trades-refill.ts [--dry] [--skip <token>] <from-block> <to-block>` (from excluded); a line per 50 ranges.
import { cfg } from "../config.ts";
import { insert, inSpan, rows, span, workload } from "../ch.ts";
import { unpricedIn } from "../projector/prices.ts";
import { tradesIn, type TradeRow } from "../projector/trades.ts";

type Old = TradeRow & { n: number };
const key = (t: { tx_hash: string; wallet: string; token: string }) => `${t.tx_hash}:${t.wallet}:${t.token}`;

/** PURE. The rows that turn the stored trades into the derived ones; kept: the keys kept_trades holds (their new row must reach it). */
export function corrections(old: Old[], now: TradeRow[], kept: Set<string>): TradeRow[] {
  const was = new Map(old.map((t) => [key(t), t]));
  return now.flatMap((t) => {
    const o = was.get(key(t));
    if (t.via === "relay" || !t.priced || !(t.usd > 0)) return [];
    if (!o) return [t];
    if (o.n !== 1 || o.via !== t.via || o.side !== t.side || o.amount !== t.amount || Math.abs(t.usd - o.usd) <= 0.01 * Math.max(t.usd, o.usd)) return [];
    const { n: _, ...row } = o;
    return [{ ...row, keep: 0, sign: -1 }, { ...t, keep: t.keep || (kept.has(key(t)) ? 1 : 0) }];
  });
}

/** tradesIn with the range's unpriced swaps, which it takes as one query parameter: halves for a range that has too many. */
async function derived(from: number, to: number): Promise<TradeRow[]> {
  const u = await unpricedIn(from, to);
  if (to - from > 1 && new Set(u.map((l) => l.tx_hash)).size > 1_500) { const mid = (from + to) >> 1; return [...await derived(from, mid), ...await derived(mid, to)]; }
  return tradesIn(from, to, undefined, u);
}

if (import.meta.main) {
  const args = process.argv.slice(2), dry = args[0] === "--dry"; if (dry) args.shift();
  const skip = args[0] === "--skip" ? args.splice(0, 2)[1].toLowerCase() : "";
  const [lo, hi] = args.map(Number), W = 2_500;
  if (!(lo > 0 && hi > lo)) throw new Error("usage: trades-refill.ts [--dry] [--skip <token>] <from-block> <to-block>");
  const sum = { ranges: 0, same: 0, raised: 0, raisedUsd: 0, lowered: 0, loweredUsd: 0, added: 0, addedUsd: 0 }, top: { usd: number; what: string }[] = [], t0 = Date.now();
  await workload.run("bulk", async () => {
    // ev_trades drops its rows after RAW_TTL_DAYS: one that is gone looks missing here and would be counted a second time (10,571 were, but for the next trap, 2027-01-01)
    const [first] = await rows<{ t: number }>("SELECT toUnixTimestamp(time) AS t FROM raw_blocks WHERE number = {lo:UInt64} LIMIT 1", { lo });
    if (!first || first.t < t0 / 1000 - cfg.rawTtlDays * 86_400 + 1_800) throw new Error(`block ${lo} is within half an hour of ev_trades' ${cfg.rawTtlDays} days, or past them`);
    for (let from = lo; from < hi; from += W) {
      const to = Math.min(from + W, hi), r = { from, to, ...await span(from, to) };
      const now = (await derived(from, to)).filter((t) => t.token !== skip);
      const old = await rows<Old>(`SELECT toString(block) AS block, tx_index, tx_hash, any(time) AS time, wallet, token, any(side) AS side, toString(any(amount)) AS amount,
          sum(t.usd * sign) AS usd, sum(t.eth * sign) AS eth, toUInt8(sum(t.priced * sign)) AS priced, any(via) AS via, max(t.keep) AS keep, toInt32(sum(sign)) AS n
        FROM ev_trades AS t WHERE t.block > {from:UInt64} AND t.block <= {to:UInt64} AND ${inSpan("t.time")} GROUP BY block, tx_index, tx_hash, wallet, token HAVING n != 0`, r);
      const was = new Map(old.map((t) => [key(t), t])), tx = [...new Set(corrections(old, now, new Set()).filter((t) => was.has(key(t))).map((t) => t.tx_hash))];
      const kept = new Set<string>();
      for (let i = 0; i < tx.length; i += 1_000) { // a query parameter holds 128 KB, ~1,700 hashes
        const h = new Set(tx.slice(i, i + 1_000));
        for (const t of await rows<TradeRow>(`SELECT tx_hash, wallet, token FROM kept_trades WHERE block > {from:UInt64} AND block <= {to:UInt64} AND wallet IN {w:Array(String)} AND tx_hash IN {tx:Array(String)}`,
          { ...r, tx: [...h], w: [...new Set(old.filter((t) => h.has(t.tx_hash)).map((t) => t.wallet))] })) kept.add(key(t));
      }
      const out = corrections(old, now, kept);
      for (const t of out) if (t.sign > 0) {
        const o = was.get(key(t)), d = t.usd - (o?.usd ?? 0);
        if (o && d < 0) { sum.lowered++; sum.loweredUsd -= d; } else if (o) { sum.raised++; sum.raisedUsd += d; } else { sum.added++; sum.addedUsd += d; }
        top.push({ usd: Math.abs(d), what: `${t.tx_hash} ${t.side} ${t.token} ${Math.round(o?.usd ?? 0)} -> ${Math.round(t.usd)}${o ? "" : " (new)"}` });
      }
      sum.same += now.length - out.filter((t) => t.sign > 0).length; sum.ranges++;
      if (top.length > 2_000) { top.sort((a, b) => b.usd - a.usd); top.length = 40; }
      // t0: a token of an earlier run over the same blocks would have ClickHouse drop the insert without a word
      if (!dry && out.length) await insert("ev_trades", out, `refill:${t0}:${from}-${to}`);
      if (sum.ranges % 50 === 0 || to === hi) console.log(JSON.stringify({ at: new Date().toISOString(), to, ...sum, raisedUsd: Math.round(sum.raisedUsd), loweredUsd: Math.round(sum.loweredUsd), addedUsd: Math.round(sum.addedUsd), s: Math.round((Date.now() - t0) / 1000) }));
    }
  });
  console.log(top.sort((a, b) => b.usd - a.usd).slice(0, 40).map((t) => t.what).join("\n"));
  process.exit(0); // own exit: open sockets would keep a one-off alive
}
