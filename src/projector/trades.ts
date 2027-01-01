// Trades: which wallet ACTED, what its balance of a token did, and what the swaps that did it were worth
// (ARCHITECTURE §3.3 ev_trades). Facts only; opinions (maybe-buy, copy gates) stay in the apps.
//
// Who acted, without traces:
// - a plain tx: its signer;
// - an ERC-4337 bundle (EntryPoint): each userOp's sender. The EntryPoint emits an op's own logs and then its
//   UserOperationEvent, so an op owns the logs after the previous UserOperationEvent up to its own;
// - a tx sent TO a wallet by someone else, the wallet being an EIP-7702 delegated account (code 0xef0100 + delegate): an app
//   operates the wallet, which acted as a userOp's sender does (via 'userop' too). Any other contract called is no wallet;
// - a Relay fill: the recipient (they paid on another chain; ev_relay says how much in USDG/WETH).
// A trade needs both: a swap of the token in the actor's segment AND a net change in the actor's own balance of it.
// A router or solver moving tokens for someone else changes nothing of its own and isn't a trade. A swap the projector
// couldn't price (a token/token pool without a bridge, unknown decimals) still makes the trade: priced = 0, its usd and
// eth unknown (written as 0; GET /v1/trades says null). agg_wallet_token sums priced trades only (migration 034).
import { insert, inSpan, rows, span } from "../ch.ts";
import { cfg } from "../config.ts";
import { NATIVE_ETH, UNIV4_POOL_MANAGER, USDG, WETH } from "../chain/constants.ts";
import { upstream } from "../chain/upstream.ts";
import { bothLegs, onlySql, QUOTE_DECIMALS, type Leg, type Only, type Unpriced } from "./prices.ts";

const ZERO = "0x0000000000000000000000000000000000000000";
export const USER_OP_EVENT = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f";

type Transfer = { log_index: number; token: string; from: string; to: string; amount: string };
type UserOp = { log_index: number; sender: string };
/** usd and eth null: no swap behind it that went the wallet's way had a price. */
export type Trade = { wallet: string; token: string; amount: bigint; usd: number | null; eth: number | null; via: "swap" | "userop" | `for:${string}` };

/** PURE. What a Relay fill cost: the USDG and WETH the solver paid in; when it paid with something else, the tx's own priced
 *  swaps that bought the token, in proportion to the amount (a batch fills several wallets). Neither: no price, never $0
 *  (7% of the fills were kept as bought for $0, 2,418 worth ~$277K in 5 days, which made their wallets' profit; 2027-01-01). */
export function fillValue(f: { token: string; amount: string; usdg_in: string; weth_in: string }, ethUsd: number, legs: Leg[]): { usd: number; eth: number; priced: 0 | 1 } {
  const eth = Number(f.weth_in) / 1e18, usd = Number(f.usdg_in) / 1e6 + eth * ethUsd;
  if (usd > 0) return { usd, eth, priced: 1 };
  const bought = legs.filter((l) => l.token === f.token && BigInt(l.token_delta) > 0n && l.usd !== null);
  const out = bought.reduce((a, l) => a + Number(l.token_delta), 0), k = out ? Number(f.amount) / out : 0, u = k * bought.reduce((a, l) => a + l.usd!, 0);
  return u > 0 ? { usd: u, eth: k * bought.filter((l) => l.quote === WETH || l.quote === NATIVE_ETH).reduce((a, l) => a + l.quote_amount, 0), priced: 1 } : { usd: 0, eth, priced: 0 };
}

/** PURE. The tx's legs, where a swap of two coins is worth what its second coin made (or cost) in the same tx: a sale that went
 *  partly coin -> other coin -> USDG was kept without that part when the other coin had no price, $10,164 of $25,319 paid, and with
 *  the other coin's market price it can be far off ($46,774 for $527 paid, a coin that hardly trades; 2027-01-01). The second coin
 *  must pass through, all but a fee, and its money is shared out by amount, so none of it counts twice. Else the leg stays as it is. */
export function throughLegs<L extends Leg>(legs: L[]): L[] {
  const out = [...legs], sure = new Set(legs.flatMap((l, i) => (l.usd !== null && l.quote in QUOTE_DECIMALS ? [i] : [])));
  const sum = (is: number[]) => is.reduce((a, i) => a + Math.abs(Number(legs[i].token_delta)), 0);
  for (let round = 0; round < 3; round++) { // a coin in between may itself have been sold through another one
    const found: [number, number][] = [];
    legs.forEach((l, i) => {
      const mid = sure.has(i) || l.quote in QUOTE_DECIMALS ? undefined : legs.find((m) => m.log_index === l.log_index && m.token === l.quote);
      if (!mid) return;
      const up = BigInt(mid.token_delta) > 0n, of = legs.flatMap((m, j) => (m.token === l.quote ? [j] : []));
      const came = sum(of.filter((j) => BigInt(legs[j].token_delta) > 0n === up)), back = of.filter((j) => BigInt(legs[j].token_delta) > 0n !== up), went = sum(back);
      if (!back.length || !back.every((j) => sure.has(j)) || went < 0.9 * came || went > 1.1 * came) return;
      found.push([i, (back.reduce((a, j) => a + out[j].usd!, 0) * Math.abs(Number(mid.token_delta))) / came]);
    });
    if (!found.length) break;
    for (const [i, usd] of found) { out[i] = { ...out[i], usd }; sure.add(i); }
  }
  return out;
}

/** PURE. The fills of a tx that no swap log tells: an address that is neither an actor nor a venue we decode (known: the contracts
 *  that logged the tx's swaps), that took one token and gave USDG or WETH for it (or both: a fill each, by their worth; $26,600 of a
 *  $76,668 purchase, 2026-12-24), or the other way round, and moved nothing else.
 *  One that gave another coin for it: both coins' legs, without a worth (throughLegs).
 *  Market makers that settle by order log an id without amounts (0xe6fb1178…, one of three parts of a sale: $26,034 kept of
 *  $40,532 paid; ~600 sales a day were short, 2027-01-01). Routers pass everything on, so they net to nothing. */
export function makerLegs(transfers: Transfer[], known: Set<string>, ethUsd: number): Leg[] {
  const net = new Map<string, Map<string, { n: bigint; at: number }>>();
  for (const t of transfers) for (const [who, d] of [[t.to, BigInt(t.amount)], [t.from, -BigInt(t.amount)]] as const) {
    if (known.has(who) || who === ZERO) continue; // minted and burned in one tx: no one's trade
    const m = net.get(who) ?? net.set(who, new Map()).get(who)!;
    m.set(t.token, { n: (m.get(t.token)?.n ?? 0n) + d, at: t.log_index });
  }
  const out: Leg[] = [];
  for (const m of net.values()) {
    const moved = [...m].filter(([, x]) => x.n !== 0n);
    if (moved.length === 2 && moved.every(([t]) => t !== USDG && t !== WETH) && (moved[0][1].n > 0n) !== (moved[1][1].n > 0n))
      for (const [[t, x], [other]] of [moved, [...moved].reverse()]) out.push({ log_index: moved[0][1].at, token: t, quote: other, token_delta: (-x.n).toString(), usd: null, quote_amount: 0 });
    const money = moved.filter(([t]) => t === USDG || t === WETH), [k, more] = moved.filter(([t]) => t !== USDG && t !== WETH);
    if (!k || more || !money.length || money.some(([, x]) => (x.n > 0n) === (k[1].n > 0n))) continue;
    const paid = money.map(([t, x]) => { const amount = Math.abs(Number(x.n)) / (t === USDG ? 1e6 : 1e18); return { quote: t, amount, usd: t === USDG ? amount : amount * ethUsd }; });
    const all = paid.reduce((a, p) => a + p.usd, 0), parts = paid.map((p) => (-k[1].n * BigInt(Math.round((1e9 * p.usd) / (all || 1)))) / 1_000_000_000n);
    parts[0] = -k[1].n - parts.slice(1).reduce((a, x) => a + x, 0n); // exactly what the coin moved
    paid.forEach((p, i) => { if (p.usd > 0) out.push({ log_index: k[1].at, token: k[0], quote: p.quote, token_delta: parts[i].toString(), usd: p.usd, quote_amount: p.amount }); });
  }
  return out;
}

const size = (x: bigint) => (x < 0n ? -x : x);
/** PURE. Which of the tx's trades have swaps for less than 97% of what the wallet moved. */
export const short = (trades: Trade[], legs: Leg[]) => trades.filter((t) => t.usd !== null &&
  legs.reduce((a, l) => a + (l.usd !== null && l.token === t.token && (BigInt(l.token_delta) > 0n) === t.amount > 0n ? size(BigInt(l.token_delta)) : 0n), 0n) * 100n < size(t.amount) * 97n);

/** PURE. A tx's legs with the makers' fills that its short trades lack: never more than the part that is missing. */
export function withMakers(trades: Trade[], legs: Leg[], makers: Leg[]): Leg[] {
  const add = short(trades, legs).flatMap((t) => {
    const same = (l: Leg) => l.token === t.token && (BigInt(l.token_delta) > 0n) === t.amount > 0n;
    const sum = (ls: Leg[]) => ls.filter(same).reduce((a, l) => a + size(BigInt(l.token_delta)), 0n);
    const fills = makers.filter(same);
    return (sum(legs) + sum(fills)) * 100n <= size(t.amount) * 103n ? fills : [];
  });
  return [...legs, ...new Set(add)];
}

/** PURE. One tx → its trades. wallet: the delegated account the tx was sent to by its signer, if it is one (operated()). */
export function tradesOfTx(signer: string, transfers: Transfer[], prices: Leg[], userOps: UserOp[], wallet?: string): Trade[] {
  // An actor's logs: a signer's whole tx, or all of a sender's userOps. A sender with several ops in one bundle gets
  // one trade per token, netted over them as a signer's swaps are, so (tx, wallet, token) names one trade: the trade
  // tables, GET /v1/trades' cursor and its clients all key on it (2026-11-19: two ops of one sender sold the same
  // token in one bundle and made two rows with one key).
  const actors = new Map<string, { lo: number; hi: number }[]>();
  if (!userOps.length) for (const a of wallet ? [signer, wallet] : [signer]) actors.set(a, [{ lo: -1, hi: Infinity }]);
  userOps.forEach((op, i) => (actors.get(op.sender) ?? actors.set(op.sender, []).get(op.sender)!).push({ lo: i ? userOps[i - 1].log_index : -1, hi: op.log_index }));
  const out: Trade[] = [];
  for (const [actor, ranges] of actors) {
    const seg = { actor, via: userOps.length || actor === wallet ? "userop" as const : "swap" as const };
    const inSeg = (l: { log_index: number }) => ranges.some((r) => l.log_index > r.lo && l.log_index < r.hi);
    const swaps = prices.filter(inSeg);
    for (const token of new Set(swaps.map((p) => p.token))) {
      let delta = 0n;
      for (const t of transfers) {
        if (!inSeg(t) || t.token !== token) continue;
        if (t.to === seg.actor) delta += BigInt(t.amount);
        if (t.from === seg.actor) delta -= BigInt(t.amount);
      }
      if (delta === 0n) continue;
      // Value: the priced swaps of this token in this segment that went the same way as the wallet's balance.
      const of = swaps.filter((p) => p.token === token), way = of.filter((p) => (BigInt(p.token_delta) > 0n) === delta > 0n);
      // A swap against another coin counts only while all of them together don't exceed what the wallet moved: pools that
      // pass the same coins through a second one of their own made a $594 sale $1,274 (a tenth of the raised trades, 2027-01-01).
      const sum0 = (ls: Leg[]) => ls.reduce((a, p) => a + size(BigInt(p.token_delta)), 0n), first = way.filter((p) => !p.second);
      const same = first.length && sum0(way) * 100n > size(delta) * 103n ? first : way;
      const valued = same.filter((p) => p.usd !== null);
      const priced = valued.length > 0; // only swaps the other way: worth unknown, never $0
      // Swaps both ways: the coin passed through, and the wallet traded what was left of it, not all of it. A route that left
      // 3,989 wei of NVDA was a purchase for $1,040, one that bought for $46.60 over nine swaps back and forth a $962 one
      // (18,307 such trades, $3.7M in 14 days, 2027-01-01). So never more than what it moved at the dearest of its swaps.
      // Not so when the pool made the swap back: a v4 hook that takes its fee in the bought coin and sells it in the same tx. The
      // wallet paid the full price for what arrived (62,000 purchases in 14 days, 1-3% each). The hook calls that swap itself, a
      // route makes all of its own: the payments agree in 4,105 of 4,122. A fee leaves the wallet most of it, too: routes and
      // liquidity deposits that use several contracts leave a speck.
      const most = delta > 0n && 2n * delta > sum0(same);
      const back = of.filter((p) => !way.includes(p) && (!most || !p.sender || same.some((s) => s.sender === p.sender)));
      const sum = valued.reduce((a, p) => a + p.usd!, 0), dearest = Math.max(...valued.map((p) => p.usd! / Number(size(BigInt(p.token_delta)))));
      // A v4 hook can settle a part of the swap its pool logs (STATICS: 10 times what moved): no more than the coins that moved.
      const seen = transfers.reduce((a, t) => a + (inSeg(t) && t.token === token ? BigInt(t.amount) : 0n), 0n), logged = sum0(same);
      const real = logged > 2n * seen ? Number(seen) / Number(logged) : 1; // a transfer tax takes less than half
      // A sale whose swaps add up to more than the wallet gave: pools that hand the same coins on to each other, each with its log
      // ($3,375 kept of a sale that paid $1,675, 2027-01-01). What it gave, at their average price. A purchase can lose a tax on the way.
      // Coins taken out of a pool position and sold in the same tx never touch the wallet: it gives a speck and is paid in full.
      const twice = delta < 0n && sum0(valued) * 100n > size(delta) * 103n && sum0(valued) < 10n * size(delta) ? Number(size(delta)) / Number(sum0(valued)) : 1;
      const k = Math.min(real, twice, back.length && sum > 0 ? Math.min(1, (dearest * Number(size(delta))) / sum) : 1);
      out.push({
        wallet: seg.actor, token, amount: delta, via: seg.via,
        usd: priced ? k * sum : null,
        eth: priced ? k * valued.filter((p) => p.quote === WETH || p.quote === NATIVE_ETH).reduce((a, p) => a + p.quote_amount, 0) : null,
      });
    }
  }
  return out;
}

/** v4 hooks that keep a fee out of the money side of a swap. The pool logs the amount before it, so a sale was worth 1-6% more
 *  than it paid and a purchase cost less than it took (4 in 10 sales for ETH, 2027-01-01). Each tells its fee in a log of its own;
 *  currency: the data word that names the coin (none: ETH), fee: the words that add up to it. Only these contracts, each checked
 *  against what moved (raw_traces): any pool's hook can log what it likes. ponytail: a list, for fees paid out in ETH, which no
 *  log but the hook's tells; every other hook's fee is read from what the pool manager gave it (hookTook). trade-check finds the next. */
export const HOOK_FEES: Record<string, { topic: string; pool: boolean; currency?: number; fee: number[] }> = {
  "0xe5e702641ea86f4ae6cc3cdaed2b886f976be044": { topic: "0xc532c43b3423e14ef72748f1c8291238829ca0af8ba9b67975ad1483485a4b4d", pool: true, currency: 0, fee: [1, 2] }, // Pons
  "0xb496109611aafb4f4b3792fff19f7bc80e5d65cc": { topic: "0xc532c43b3423e14ef72748f1c8291238829ca0af8ba9b67975ad1483485a4b4d", pool: true, currency: 0, fee: [1, 2] },
  "0x15e5e7206c661a1e881f5cd33a94eaf2328fa8cc": { topic: "0x7edb776720525c439f21754273aa041d1d10d0df5bb888af96f08ce359b373cb", pool: true, currency: 0, fee: [1] },
  "0x0af57f62982d03066ef917acad87f771c06528ec": { topic: "0x639358c9dfe96c6ea2ec519dc28116a00338fb17bf39881403037495072376ce", pool: true, fee: [2, 3, 4] },
  ...Object.fromEntries(["0xb17f8f2028325be1ec3e2157e215c4107eae9fec", "0xf1ee073811b14359d850825e48d200483200edcd", "0x556fe94482d09c3c6eded0f3829207b4110b2dcd"]
    .map((h) => [h, { topic: "0x68007815d9d398485be662c351b4cdcf4c613f5e29d03eecc6ef2e0a74eabf2e", pool: false, currency: 0, fee: [1] }])),
};
export type FeeLog = { log_index: number; address: string; topic1: string; data: string };

/** The v4 pool manager's ERC-6909 Transfer: a credit it keeps for someone (from nobody: given, to nobody: paid out or used). */
export const CLAIM = "0x1b3d7edb2e9c0b0e7c525b20aaaef0f5940d2ed71663c7d39266ecafac728859";
/** Hooks that have the manager pay their fee to other contracts of theirs, and the log they write right after: all it paid out since the swap. */
export const PAYS_OUT: Record<string, string> = { "0x4e3468951d49f2eea976ed0d6e75ffcb44a9a544": "0x1d9f7b5e" }; // four receivers seen in 60,000 blocks (2027-01-01)
/** What the v4 pool manager gave (amount > 0) or got back. */
export type Moved = { log_index: number; who: string; coin: string; amount: bigint };

/** PURE. The fee each leg's hook kept out of the money side, by the leg's place: what the manager gave the pool's hook in that coin, less
 *  what came back, each movement with the nearest swap of a pool of that hook. Facts of the manager and the coin, so no hook can make one up.
 *  Without it a sale was 1-3% above what it paid at ~2% of the hooks' sales (2027-01-01). ends: the PAYS_OUT hooks' logs. */
export function hookTook(legs: { log_index: number; pool: string; quote: string }[], hooks: Map<string, string>, moves: Moved[], ends: { log_index: number; address: string }[]): Map<number, bigint> {
  const took = new Map<number, bigint>();
  const end = legs.map((l) => (PAYS_OUT[hooks.get(l.pool) ?? ""] ? ends.find((e) => e.address === hooks.get(l.pool) && e.log_index > l.log_index)?.log_index ?? 0 : 0));
  for (const m of moves) {
    const far = (i: number) => Math.abs(legs[i].log_index - m.log_index);
    const i = legs.flatMap((l, j) => {
      const h = hooks.get(l.pool);
      return h && !HOOK_FEES[h] && l.quote === m.coin && (PAYS_OUT[h] ? m.log_index > l.log_index && m.log_index < end[j] : m.who === h) ? [j] : [];
    }).sort((a, b) => far(a) - far(b))[0];
    if (i !== undefined) took.set(i, (took.get(i) ?? 0n) + m.amount);
  }
  return took;
}

/** PURE. The tx's legs at what the trader got or gave, the hooks' fees (HOOK_FEES' logs, and took: hookTook) taken into account. A logged
 *  fee belongs to the nearest swap of its pool against its coin that has none yet: some hooks log it before the swap, some after. */
export function afterFees<L extends Leg & { pool: string; quote_delta: string }>(legs: L[], logs: FeeLog[], took = new Map<number, bigint>()): L[] {
  const out = [...legs], taken = new Set<number>();
  const less = (i: number, fee: number) => {
    const l = legs[i], share = fee / Math.abs(Number(l.quote_delta));
    if (!(share > 0 && share < 0.5)) return;
    const k = BigInt(l.token_delta) < 0n ? 1 - share : 1 + share;
    out[i] = { ...l, usd: l.usd === null ? null : l.usd * k, quote_amount: l.quote_amount * k };
  };
  for (const [i, fee] of took) less(i, Number(fee));
  for (const f of logs) {
    const h = HOOK_FEES[f.address], word = (i: number) => f.data.slice(2 + 64 * i, 66 + 64 * i);
    if (!h || f.data.length < 2 + 64 * (Math.max(...h.fee) + 1)) continue;
    const coin = h.currency === undefined ? NATIVE_ETH : `0x${word(h.currency).slice(24)}`, fee = Number(h.fee.reduce((a, i) => a + BigInt(`0x${word(i)}`), 0n));
    const far = (i: number) => Math.abs(legs[i].log_index - f.log_index);
    const i = legs.flatMap((l, j) => (!taken.has(j) && l.quote === coin && (h.pool ? l.pool === f.topic1 : l.pool.length === 66) ? [j] : [])).sort((a, b) => far(a) - far(b))[0];
    if (i === undefined) continue;
    taken.add(i);
    less(i, fee);
  }
  return out;
}

const hookOf = new Map<string, string>(); // never changes; "" = none. ponytail: grows with the pools that trade (~100 bytes each), cleared at 500,000
/** The hook of each v4 pool that has one. */
async function hooksOf(pools: string[]): Promise<Map<string, string>> {
  if (hookOf.size > 500_000) hookOf.clear();
  const ask = [...new Set(pools)].filter((p) => p.length === 66 && !hookOf.has(p));
  for (let i = 0; i < ask.length; i += 1_000)
    for (const p of await rows<{ pool: string; hooks: string }>("SELECT pool, hooks FROM pools FINAL PREWHERE pool IN {p:Array(String)}", { p: ask.slice(i, i + 1_000) })) hookOf.set(p.pool, p.hooks === ZERO ? "" : p.hooks);
  return new Map(pools.flatMap((p) => (hookOf.get(p) ? [[p, hookOf.get(p)!]] : [])));
}

/** Services that buy a coin with their own money for a wallet that paid them elsewhere; its trade gets via "for:<contract>".
 *  Only ones someone looked at (scripts: many buyers, many coins, one buyer a tx): a rule for every such tx would let
 *  anyone buy a coin "for" a known wallet and have it read as that wallet's purchase. */
export const BUYS_FOR = new Set(["0x5399d94d2cab7c252a6034042e1917a0e5e17a18"]); // "DepositPool", unverified: 2,075 of 2,089 txs one purchase, 938 wallets, 274 coins (2027-01-01)

/** PURE. The purchase a service made, as the trade of the wallet it was for: of each bought token the one that ends up with the
 *  most of it, if it sends nothing; of those the one worth the most (a pool's hook keeps a little, often in another token).
 *  It cost what the service paid in USDG, else the swaps' price. */
export function boughtFor(transfers: Transfer[], legs: Leg[], service: string): Trade[] {
  const best = [...new Set(legs.filter((l) => BigInt(l.token_delta) > 0n).map((l) => l.token))].flatMap((token) => {
    const net = new Map<string, bigint>();
    for (const t of transfers) if (t.token === token) for (const [who, d] of [[t.from, -BigInt(t.amount)], [t.to, BigInt(t.amount)]] as const) net.set(who, (net.get(who) ?? 0n) + d);
    const top = [...net].reduce((a, b) => (b[1] > a[1] ? b : a), ["", 0n] as [string, bigint])[0];
    return !top || top === ZERO || transfers.some((t) => t.from === top) ? [] : tradesOfTx(top, transfers, legs, []).filter((t) => t.token === token);
  }).sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0))[0];
  if (!best) return [];
  const paid = transfers.reduce((a, t) => a + (t.token !== USDG ? 0 : (t.from === service ? 1 : 0) - (t.to === service ? 1 : 0)) * Number(t.amount), 0) / 1e6;
  return [{ ...best, ...(paid > 0 ? { usd: paid } : {}), via: `for:${service}` }];
}

/** PURE. Does the tx swap a token both ways? */
export const twoWay = (legs: Leg[]) => legs.some((a) => BigInt(a.token_delta) > 0n && legs.some((b) => b.token === a.token && BigInt(b.token_delta) < 0n));

const delegated = new Map<string, boolean>();
/** Those of the accounts that are EIP-7702 delegated wallets, by their code at the tip: asked once each (a few an hour). */
export async function operated(accounts: string[], code = (a: string) => (node ??= upstream(cfg.upstreamHttp)).call<string>("eth_getCode", [a, "latest"])): Promise<Set<string>> {
  if (delegated.size > 200_000) delegated.clear();
  const ask = [...new Set(accounts)].filter((a) => !delegated.has(a));
  for (let i = 0; i < ask.length; i += 50) await Promise.all(ask.slice(i, i + 50).map(async (a) => { delegated.set(a, (await code(a)).toLowerCase().startsWith("0xef0100")); }));
  return new Set(accounts.filter((a) => delegated.get(a)));
}
let node: ReturnType<typeof upstream> | undefined;

/** Trades for every tx in (from, to] with a swap, priced (ev_prices) or not (unpriced: derivePrices' legs), plus Relay
 *  fills. only (src/tools/venue-backfill.ts): just txs with a price of that subset and no trade yet, no Relay fills. */
export async function deriveTrades(from: number, to: number, o?: Only, unpriced: Unpriced[] = []): Promise<number> {
  const out = await tradesIn(from, to, o, unpriced);
  await insert("ev_trades", out, `${o ? `${o.tag}-` : ""}trades:${from}-${to}`);
  return out.length;
}

export type TradeRow = { block: string; tx_index: number; tx_hash: string; time: string; wallet: string; token: string; side: "buy" | "sell"; amount: string;
  usd: number; eth: number; priced: number; via: string; keep: number; sign: number };

/** deriveTrades' rows, not stored (src/tools/trades-refill.ts compares them with the stored ones). */
export async function tradesIn(from: number, to: number, o?: Only, unpriced: Unpriced[] = []): Promise<TradeRow[]> {
  // The unpriced txs travel as a query parameter, and its 128 KB hold ~1,700: a range with more (2,500 busy blocks, 2026-12-20) goes in halves.
  const u = [...new Set(unpriced.map((l) => l.tx_hash))];
  if (u.length > 1_500 && to - from > 1) {
    const mid = (from + to) >> 1, low = (l: Unpriced) => Number(l.block) <= mid;
    return [...await tradesIn(from, mid, o, unpriced.filter(low)), ...await tradesIn(mid, to, o, unpriced.filter((l) => !low(l)))];
  }
  const r = { from, to, u, ...await span(from, to), ...(o ? { only_pools: o.pools ?? [] } : {}) };
  const only = o ? `${onlySql(o)}) AND hash NOT IN (SELECT tx_hash FROM ev_trades WHERE block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()}` : "";
  const txs = await rows<{ block: string; tx_index: number; tx_hash: string; time: string; signer: string; callee: string; keep: number }>(
    `SELECT block, tx_index, hash AS tx_hash, time, \`from\` AS signer, \`to\` AS callee, keep FROM raw_txs
     WHERE block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()}
       AND (hash IN (SELECT tx_hash FROM ev_prices WHERE block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()} ${only}) OR hash IN {u:Array(String)})`, r);
  const byTx = <T extends { tx_hash: string }>(xs: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of xs) (m.get(x.tx_hash) ?? m.set(x.tx_hash, []).get(x.tx_hash)!).push(x);
    return m;
  };
  const inRange = `block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()}
    AND (tx_hash IN (SELECT tx_hash FROM ev_prices WHERE block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()}) OR tx_hash IN {u:Array(String)})`;
  const transfers = byTx(await rows<Transfer & { tx_hash: string }>(
    `SELECT tx_hash, log_index, token, \`from\`, \`to\`, toString(amount) AS amount FROM ev_transfers WHERE standard = 'erc20' AND sign = 1 AND ${inRange}`, r));
  // the logs that say who acted (userOps) and what the hooks kept, in one read
  const logs = await rows<FeeLog & { tx_hash: string; sender: string; claim: number; topic2: string; topic3: string }>(
    `SELECT tx_hash, log_index, address, topic1, topic2, topic3, if(topic0 = {uoe:String}, concat('0x', substring(topic2, 27)), '') AS sender, topic0 = {claim:String} AS claim, if(topic0 = {uoe:String}, '', data) AS data
     FROM raw_logs WHERE (topic0 = {uoe:String} OR (address IN {hooks:Array(String)} AND topic0 IN {fees:Array(String)}) OR (address = {v4:String} AND topic0 = {claim:String})
       OR (address IN {out:Array(String)} AND substring(topic0, 1, 10) IN {ends:Array(String)})) AND sign = 1 AND ${inRange} ORDER BY log_index`,
    { ...r, uoe: USER_OP_EVENT, hooks: Object.keys(HOOK_FEES), fees: [...new Set(Object.values(HOOK_FEES).map((h) => h.topic))], v4: UNIV4_POOL_MANAGER, claim: CLAIM, out: Object.keys(PAYS_OUT), ends: Object.values(PAYS_OUT) });
  const ops = byTx(logs.filter((l) => l.sender)), fees = byTx(logs.filter((l) => !l.sender && !l.claim)), claims = byTx(logs.filter((l) => l.claim));
  const swaps = byTx(await rows<Leg & { tx_hash: string; pool: string; quote_delta: string; eth_usd: number }>(
    `SELECT tx_hash, log_index, pool, token, quote, toString(token_delta) AS token_delta, toString(quote_delta) AS quote_delta, usd, quote_amount, eth_usd FROM ev_prices WHERE sign = 1 AND ${inRange}`, r));
  const hooks = await hooksOf([...swaps.values()].flat().map((l) => l.pool)), who = (t: string) => `0x${t.slice(26)}`;
  for (const [h, legs] of swaps) {
    const f = fees.get(h) ?? [], moves: Moved[] = [];
    if (legs.some((l) => hooks.has(l.pool))) {
      for (const t of transfers.get(h) ?? []) if (t.from === UNIV4_POOL_MANAGER || t.to === UNIV4_POOL_MANAGER)
        moves.push(t.from === UNIV4_POOL_MANAGER ? { log_index: t.log_index, who: t.to, coin: t.token, amount: BigInt(t.amount) } : { log_index: t.log_index, who: t.from, coin: t.token, amount: -BigInt(t.amount) });
      for (const c of claims.get(h) ?? []) { // given to or taken from a holder; one passed on to another holder stays out of the trader's hands
        const given = who(c.topic1) === ZERO;
        if (given || who(c.topic2) === ZERO) moves.push({ log_index: c.log_index, who: who(given ? c.topic2 : c.topic1), coin: who(c.topic3), amount: BigInt(`0x${c.data.slice(66, 130)}`) * (given ? 1n : -1n) });
      }
    }
    if (f.length || moves.length) swaps.set(h, afterFees(legs, f, hookTook(legs, hooks, moves, f)));
  }
  const prices = byTx([...[...swaps.values()].flat().flatMap(bothLegs), ...unpriced]);
  for (const [h, legs] of prices) if (legs.some((l) => !(l.quote in QUOTE_DECIMALS))) prices.set(h, throughLegs(legs));
  const back = [...prices].filter(([, legs]) => twoWay(legs)).map(([h]) => h);
  for (let i = 0; i < back.length; i += 1_000)
    for (const s of await rows<{ tx_hash: string; log_index: number; sender: string }>(
      `SELECT tx_hash, log_index, sender FROM ev_swaps WHERE block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()} AND sign = 1 AND tx_hash IN {h:Array(String)}`, { ...r, h: back.slice(i, i + 1_000) }))
      for (const l of prices.get(s.tx_hash)!) if (l.log_index === s.log_index) l.sender = s.sender;

  // called by someone else, and its balance of a traded token changed: a wallet an app operates, or a bot's own contract
  const moved = txs.filter((tx) => tx.callee && tx.callee !== tx.signer && !ops.has(tx.tx_hash)
    && tradesOfTx(tx.callee, transfers.get(tx.tx_hash) ?? [], prices.get(tx.tx_hash) ?? [], []).length).map((tx) => tx.callee);
  const wallets = moved.length ? await operated(moved) : new Set<string>();
  const walletOf = (tx: { signer: string; callee: string }) => (tx.callee !== tx.signer && wallets.has(tx.callee) ? tx.callee : undefined);
  const of = (tx: { tx_hash: string; signer: string; callee: string }, legs: Leg[]): Trade[] => {
    const xs = transfers.get(tx.tx_hash) ?? [], bought = BUYS_FOR.has(tx.callee) ? boughtFor(xs, legs, tx.callee) : [];
    if (bought.length) return bought;
    return tradesOfTx(tx.signer, xs, legs, ops.get(tx.tx_hash) ?? [], walletOf(tx));
  };
  const got = new Map(txs.map((tx) => [tx.tx_hash, of(tx, prices.get(tx.tx_hash) ?? [])]));
  // Sales and purchases that our swaps explain only in part: the rest may be a market maker's fill (~1% of the txs)
  const part = txs.filter((tx) => got.get(tx.tx_hash)!.some((t) => t.usd === null) || short(got.get(tx.tx_hash)!, prices.get(tx.tx_hash) ?? []).length);
  for (let i = 0; i < part.length; i += 1_000) {
    const slice = part.slice(i, i + 1_000), venues = byTx(await rows<{ tx_hash: string; emitter: string }>(
      `SELECT tx_hash, emitter FROM ev_swaps WHERE block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()} AND sign = 1 AND tx_hash IN {h:Array(String)}`, { ...r, h: slice.map((t) => t.tx_hash) }));
    for (const tx of slice) {
      const v = venues.get(tx.tx_hash) ?? [], legs = prices.get(tx.tx_hash) ?? [], eth = Math.max(0, ...legs.map((l) => (l as { eth_usd?: number }).eth_usd ?? 0)), actors = ops.get(tx.tx_hash)?.map((o) => o.sender) ?? [tx.signer, walletOf(tx) ?? tx.signer];
      const makers = makerLegs(transfers.get(tx.tx_hash) ?? [], new Set([...actors, ...v.map((x) => x.emitter)]), eth);
      const all = throughLegs([...legs, ...makers]), now = all.slice(0, legs.length); // a maker can be the one who bought the coin in between
      got.set(tx.tx_hash, of(tx, withMakers(got.get(tx.tx_hash)!, now, all.slice(legs.length).filter((l) => l.usd !== null))));
    }
  }

  const out: TradeRow[] = [];
  for (const tx of txs) {
    for (const t of got.get(tx.tx_hash)!) {
      out.push({ block: tx.block, tx_index: tx.tx_index, tx_hash: tx.tx_hash, time: tx.time, wallet: t.wallet, token: t.token,
        side: t.amount > 0n ? "buy" : "sell", amount: t.amount.toString(), usd: t.usd ?? 0, eth: t.eth ?? 0, priced: t.usd === null ? 0 : 1,
        via: t.via, keep: tx.keep, sign: 1 });
    }
  }
  if (o) return out;
  // Relay fills: the recipient bought, paid in USDG and/or WETH on the solver's side.
  const fills = await rows<{ block: string; tx_index: number; tx_hash: string; time: string; recipient: string; token: string; amount: string; usdg_in: string; weth_in: string; keep: number }>(
    `SELECT block, tx_index, tx_hash, time, recipient, token, toString(amount) AS amount, toString(usdg_in) AS usdg_in, toString(weth_in) AS weth_in, keep
     FROM ev_relay WHERE block > {from:UInt64} AND block <= {to:UInt64} AND ${inSpan()} AND sign = 1`, r);
  if (!fills.length) return out; // most rounds: no fill, no need of the price below (a day read per range in trades-refill.ts: a core, 2027-01-01)
  // The last day first (a day partition or two instead of all of raw), then everything.
  const lastEthUsd = (bound: string) => rows<{ p: number }>(`SELECT eth_usd AS p FROM ev_prices WHERE block <= {to:UInt64} AND eth_usd > 0 ${bound} ORDER BY block DESC LIMIT 1`, r);
  const ethUsd = Number(((await lastEthUsd("AND time >= toDateTime({t1:UInt32}) - INTERVAL 1 DAY"))[0] ?? (await lastEthUsd(""))[0])?.p ?? 0);
  for (const f of fills) {
    // a recipient who signed the fill and bought through a priced swap (a curve, a pool) has its trade already
    if (out.some((t) => t.tx_hash === f.tx_hash && t.wallet === f.recipient && t.token === f.token)) continue;
    out.push({ block: f.block, tx_index: f.tx_index, tx_hash: f.tx_hash, time: f.time, wallet: f.recipient, token: f.token, side: "buy",
      amount: f.amount, ...fillValue(f, ethUsd, prices.get(f.tx_hash) ?? []), via: "relay", keep: f.keep, sign: 1 });
  }
  return out;
}
