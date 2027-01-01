// One-off (2027-01-01): Relay buys kept as bought for $0 (the solver paid in neither USDG nor WETH; projector/trades.ts fillValue
// prices them since). Each gets a sign -1 copy and a new row, through ev_trades, so agg_wallet_token and kept_trades follow by
// their views, as in dedupe-trades.ts. The cost: the token's close in the fill's own minute, in its most-traded verified pool
// (the raw prices of the tx are gone after RAW_TTL_DAYS); none there, or a cost above all
// its pools traded in that minute (the fill's own swap is in it; a fake close made one $926M): priced 0, so the buy leaves the profit figures.
// A repaired row is no longer found, so a re-run continues. `node src/tools/relay-zero-fix.ts [--dry]`.
import { insert, rows, workload } from "../ch.ts";

const dry = process.argv.includes("--dry"), WIDE = "max_rows_to_read = 0, max_threads = 2";
type T = { block: string; tx_index: number; tx_hash: string; ts: number; wallet: string; token: string; amount: string; keep: number };
const COLS = "block, tx_index, tx_hash, toUnixTimestamp(time) AS ts, wallet, token, toString(amount) AS amt, keep";
const KEY = (t: T) => `${t.tx_hash}.${t.wallet}.${t.token}`;

await workload.run("bulk", async () => {
  const get = (sql: string) => rows<T & { amt: string }>(sql).then((r) => r.map(({ amt, ...t }) => ({ ...t, ts: Number(t.ts), amount: amt })));
  const bad = new Map<string, T>();
  for (const t of await get(`SELECT ${COLS} FROM kept_trades FINAL WHERE via = 'relay' AND usd = 0 AND priced = 1 AND sign = 1 SETTINGS ${WIDE}`)) bad.set(KEY(t), t);
  const kept = bad.size;
  for (const t of await get(`SELECT any(t.block) AS block, any(t.tx_index) AS tx_index, t.tx_hash AS tx_hash, toUnixTimestamp(any(t.time)) AS ts, t.wallet AS wallet, t.token AS token,
    toString(any(t.amount)) AS amt, max(t.keep) AS keep FROM ev_trades AS t WHERE t.via = 'relay' AND t.usd = 0 AND t.priced = 1 GROUP BY tx_hash, wallet, token HAVING sum(t.sign) > 0 SETTINGS ${WIDE}`)) bad.set(KEY(t), t);
  const all = [...bad.values()], toks = [...new Set(all.map((t) => t.token))], dec = new Map<string, number>(), px = new Map<string, { p: number; v: number }>();
  for (let i = 0; i < toks.length; i += 1_000)
    for (const d of await rows<{ token: string; decimals: number }>("SELECT token, decimals FROM serve_tokens FINAL WHERE decimals >= 0 AND token IN {t:Array(String)}", { t: toks.slice(i, i + 1_000) })) dec.set(d.token, d.decimals);
  for (let i = 0; i < toks.length; i += 200) {
    const t = toks.slice(i, i + 200), s = new Set(t), m = [...new Set(all.filter((x) => s.has(x.token)).map((x) => x.ts - (x.ts % 60)))];
    for (let j = 0; j < m.length; j += 2_000)
      for (const c of await rows<{ token: string; m: number; p: number; vol: number }>(
        `SELECT token, toUnixTimestamp(minute) AS m, argMax(c, v) AS p, sum(v) AS vol FROM (SELECT token, minute, pool, argMaxMerge(close_usd) AS c, sum(volume_usd) AS v FROM agg_candles_1m
           WHERE token IN {t:Array(String)} AND minute IN (SELECT toDateTime(arrayJoin({m:Array(UInt32)}))) GROUP BY token, minute, pool)
         WHERE c > 0 AND pool IN (SELECT pool FROM pools FINAL PREWHERE token0 IN {t:Array(String)} OR token1 IN {t:Array(String)} WHERE verified = 1)
         GROUP BY token, minute SETTINGS ${WIDE}`, { t, m: m.slice(j, j + 2_000) })) px.set(`${c.token}.${c.m}`, { p: Number(c.p), v: Number(c.vol) });
  }
  const cost = (t: T) => { const d = dec.get(t.token), p = px.get(`${t.token}.${t.ts - (t.ts % 60)}`); if (d == null || !p) return 0; const u = (Number(t.amount) / 10 ** d) * p.p; return u <= p.v * 1.05 ? u : 0; };
  const out = all.map((t) => ({ t, usd: cost(t) })), priced = out.filter((o) => o.usd > 0);
  console.log(JSON.stringify({ dry, kept, all: all.length, priced: priced.length, unpriced: all.length - priced.length, usd: Math.round(priced.reduce((a, o) => a + o.usd, 0)),
    top: [...priced].sort((a, b) => b.usd - a.usd).slice(0, 5).map((o) => [Math.round(o.usd), o.t.token, o.t.tx_hash]) }));
  if (dry) { // against what the tx's own swaps say, where the raw prices are still there
    const sample = priced.filter((o) => o.t.ts > Date.now() / 1000 - 2 * 86_400), h = sample.map((o) => o.t.tx_hash), own = new Map<string, number>();
    for (let i = 0; i < h.length; i += 1_000)
      for (const r of await rows<{ k: string; p: number }>(`SELECT concat(tx_hash, '.', token) AS k, sum(usd) / sum(toFloat64(token_delta)) AS p FROM ev_prices
        WHERE sign = 1 AND token_delta > 0 AND usd > 0 AND time > now() - INTERVAL 3 DAY AND tx_hash IN {h:Array(String)} GROUP BY k SETTINGS ${WIDE}`, { h: h.slice(i, i + 1_000) })) own.set(r.k, Number(r.p));
    const q = sample.flatMap((o) => { const p = own.get(`${o.t.tx_hash}.${o.t.token}`); return p ? [o.usd / (Number(o.t.amount) * p)] : []; }).sort((a, b) => a - b), at = (x: number) => Number(q[Math.floor(x * (q.length - 1))]?.toFixed(3));
    console.log(JSON.stringify({ compared: q.length, ratio: { p5: at(0.05), p25: at(0.25), p50: at(0.5), p75: at(0.75), p95: at(0.95) } }));
    return;
  }
  for (let i = 0; i < out.length; i += 5_000) {
    const row = ({ ts, ...t }: T) => ({ ...t, time: ts, side: "buy", eth: 0, via: "relay" });
    await insert("ev_trades", out.slice(i, i + 5_000).flatMap((o) => [{ ...row(o.t), usd: 0, priced: 1, keep: 0, sign: -1 }, { ...row(o.t), usd: o.usd, priced: o.usd > 0 ? 1 : 0, sign: 1 }]), `relay-zero-fix:${out[i].t.tx_hash}:${i}`);
  }
  console.log("done");
});
process.exit(0);
