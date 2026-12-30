import assert from "node:assert/strict";
import { test } from "node:test";
import { flatten } from "../ingest/traces.ts";
import { checkBlock, derive, type Block, type Receipt, type Traced, calm, sellsOf, tooBusy } from "./trace-fill.ts";
import { expected } from "./crash-check.ts";

const A = (n: number) => "0x" + n.toString(16).padStart(40, "0"), H = (n: number) => "0x" + n.toString(16).padStart(64, "0");
const block: Block = { hash: H(9), number: "0x1", timestamp: "0x5", transactions: [
  { hash: H(1), from: A(1), to: A(2), value: "0x5", type: "0x2" }, { hash: H(2), from: A(1), to: null, value: "0x0", type: "0x2" }, { hash: H(3), from: A(7), to: A(8), value: "0x0", type: "0x6a" }] };
const receipts: Receipt[] = [{ transactionHash: H(1), status: "0x1", contractAddress: null }, { transactionHash: H(2), status: "0x1", contractAddress: A(3) }, { transactionHash: H(3), status: "0x1", contractAddress: null }];
const good = (): Traced => [{ txHash: H(1), result: { type: "CALL", from: A(1), to: A(2), value: "0x5" } },
  { txHash: H(2), result: { type: "CREATE", from: A(1), to: A(3), value: "0x0" } }, { txHash: H(3), result: { type: "CALL", from: A(0), to: A(8) } }];

test("checkBlock takes only a trace of our own block", () => {
  assert.equal(checkBlock(block, receipts, good()), null);
  const bad = (f: (t: Traced) => void) => { const t = good(); f(t); return checkBlock(block, receipts, t); };
  assert.match(bad((t) => t.pop())!, /2 traces/);
  assert.match(bad((t) => { t[0].txHash = H(4); })!, /is not/);
  assert.match(bad((t) => { t[0].result!.from = A(5); })!, /from/);
  assert.match(bad((t) => { t[0].result!.value = "0x6"; })!, /value/);
  assert.match(bad((t) => { t[0].result!.error = "execution reverted"; })!, /our status/);
  assert.match(bad((t) => { t[1].result!.to = A(4); })!, /to/);
  assert.match(bad((t) => { delete t[1].result; })!, /no trace/);
});

test("derive: creations, curve payouts and fan-outs of a tx; nothing of a failed one", () => {
  const root = { type: "CALL", from: A(1), to: A(2), value: "0x0", calls: [
    { type: "CREATE2", from: A(2), to: A(50), value: "0x0" }, { type: "CREATE", from: A(2), to: A(51), error: "out of gas" },
    { type: "CALL", from: A(9), to: A(1), value: "0x7" }, { type: "DELEGATECALL", from: A(2), to: A(60), value: "0x3" },
    ...[20, 21, 22, 23, 24, 24].map((n) => ({ type: "CALL", from: A(2), to: A(n), value: "0x2" })), { type: "CALL", from: A(2), to: A(2), value: "0x2" }] };
  const d = derive(flatten(7, 5, 3, H(1), root), new Set([A(9)]));
  assert.deepEqual(d.creations.map((c) => [c.created, c.creator, c.signer]), [[A(50), A(2), A(1)]]);
  assert.deepEqual(d.payouts.map((p) => [p.curve, p.recipient, p.amount, p.idx]), [[A(9), A(1), "7", 3]]);
  assert.deepEqual(d.fanouts.map((f) => [f.dst, f.value, f.n]), [[A(20), "2", 5], [A(21), "2", 5], [A(22), "2", 5], [A(23), "2", 5], [A(24), "4", 5]]);
  const f = derive(flatten(7, 5, 3, H(1), { ...root, error: "execution reverted" }), new Set([A(9)]));
  assert.equal(f.creations.length + f.payouts.length + f.fanouts.length, 0);
});

test("expected: rows per 10-block batch, as the live views count them", () => {
  const tx = { block: 12, tx_index: 1, from: A(1), to: A(2), created: "", type: 2, status: 1, value: "5" };
  const e = expected({ raw_txs: [tx, { ...tx, to: A(1), value: "0" }, { ...tx, status: 0 }, { ...tx, type: 106 }],
    ev_transfers: [{ block: 19, log_index: 1, from: A(1), to: A(2), standard: "erc20" }, { block: 20, log_index: 1, from: A(1), to: A(1), standard: "erc20" }, { block: 20, log_index: 2, from: A(1), to: A(2), standard: "erc721" }],
    ev_swaps: [], ev_relay: [] });
  assert.deepEqual([e.idx_wallet_txs.get(1), e.native_edges.get(1), e.kept_transfers.get(1), e.kept_transfers.get(2), e.kept_transfers_by_wallet.get(1), e.kept_transfers_by_wallet.get(2)], [5, 1, 1, 1, 2, 1]);
});

test("the fill waits while live is behind, and when live doesn't answer", async () => {
  const ok = { age: 1, ingest: 20, projector: 20, load: 10 };
  assert.equal(tooBusy(ok, 22), null);
  for (const x of [{ age: 11 }, { ingest: 51 }, { projector: 201 }, { load: 23 }]) assert.ok(tooBusy({ ...ok, ...x }, 22));
  const answers: (string | null | Error)[] = ["behind", new Error("down"), null];
  let n = 0;
  await calm(async () => { const a = answers[n++]; if (a instanceof Error) throw a; return a; }, 1, 0);
  assert.equal(n, 3);
});

test("a curve that gets its own token back sold it", () => {
  const T = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", w = (n: number) => "0x" + n.toString(16).padStart(64, "0");
  const rc = (n: number, address: string, topics: string[]): Receipt => ({ transactionHash: H(n), status: "0x1", contractAddress: null, logs: [{ address, topics }] });
  const m = new Map([[A(20), A(30)]]);
  assert.deepEqual(sellsOf([rc(1, A(20), [T, w(5), w(30)]), rc(2, A(20), [T, w(30), w(5)]), rc(3, A(21), [T, w(5), w(30)]), rc(4, A(20), [T, w(5), w(30), w(1)])], m), [H(1) + A(30)]);
});
