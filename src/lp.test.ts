import { test } from "node:test";
import assert from "node:assert/strict";
import { lpRows, NPM_DEC, NPM_INC, V2_BURN, V2_MINT, V3_BURN, V3_MINT, V4_MODIFY, type LpLog } from "./lp.ts";

const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const w = (v: bigint) => (v < 0n ? (1n << 256n) + v : v).toString(16).padStart(64, "0");
const t = (v: bigint) => "0x" + w(v);
const a = (s: string) => "0x" + "0".repeat(24) + s.slice(2);
const POOL = "0x" + "11".repeat(20), NPM = "0x" + "22".repeat(20), USER = "0x" + "33".repeat(20), PM = "0x" + "44".repeat(20);
const MANAGER = "0x" + "55".repeat(20), ID = "0x" + "66".repeat(32);
const mint = (owner: string, lo: bigint, hi: bigint, liq: bigint, i: number): LpLog =>
  ({ address: POOL, topics: [V3_MINT, a(owner), t(lo), t(hi)], data: "0x" + w(BigInt(NPM)) + w(liq) + w(5n) + w(7n), log_index: i });
const burn = (owner: string, liq: bigint, i: number): LpLog =>
  ({ address: POOL, topics: [V3_BURN, a(owner), t(-600n), t(600n)], data: "0x" + w(liq) + w(5n) + w(7n), log_index: i });
const npm = (topic: string, id: bigint, liq: bigint, i: number): LpLog => ({ address: NPM, topics: [topic, t(id)], data: "0x" + w(liq) + w(5n) + w(7n), log_index: i });

test("v3: a direct Mint keeps its owner; an NPM's Mint takes the tokenId of the IncreaseLiquidity after it", () => {
  const rows = lpRows([mint(USER, -600n, 600n, 1000n, 1), mint(NPM, -600n, 600n, 500n, 3), npm(NPM_INC, 42n, 500n, 5)], 9, "0xabc");
  assert.deepEqual(rows.map((r) => [r.owner, r.nft, r.token_id, r.liquidity, r.tick_lower, r.tick_upper, r.pool, r.venue]), [
    [USER, "", "0", "1000", -600, 600, POOL, 3],
    [NPM, NPM, "42", "500", -600, 600, POOL, 3],
  ]);
});

test("v3: a Burn is negative, pairs with DecreaseLiquidity, and a zero burn (fees only) is left out", () => {
  const rows = lpRows([burn(NPM, 0n, 1), burn(NPM, 300n, 2), npm(NPM_DEC, 42n, 300n, 4)], 9, "0xabc");
  assert.deepEqual(rows.map((r) => [r.liquidity, r.token_id, r.log_index]), [["-300", "42", 2]]);
});

test("v3: an IncreaseLiquidity for another amount pairs with nothing (the row stays the NPM's, no tokenId)", () => {
  const rows = lpRows([mint(NPM, 0n, 60n, 500n, 1), npm(NPM_INC, 42n, 499n, 2)], 9, "0xabc");
  assert.deepEqual(rows.map((r) => [r.nft, r.token_id]), [["", "0"]]);
});

test("a tick outside int24's range (a contract borrowing the event's signature) is not a row", () => {
  assert.deepEqual(lpRows([mint(USER, 2n ** 160n, 600n, 1000n, 1), mint(USER, -600n, 887273n, 1000n, 2), mint(USER, -887272n, 887272n, 1000n, 3)], 9, "0xabc").map((r) => r.log_index), [3]);
});

test("v4: ModifyLiquidity by pool id, signed delta, salt kept", () => {
  const data = "0x" + w(-887220n) + w(887220n) + w(-77n) + w(42n);
  const rows = lpRows([{ address: MANAGER, topics: [V4_MODIFY, ID, a(PM)], data, log_index: 8 }], 9, "0xabc");
  assert.deepEqual(rows, [{ pool: ID, venue: 4, manager: MANAGER, owner: PM, nft: "", token_id: "0", tick_lower: -887220, tick_upper: 887220,
    salt: "0x" + w(42n), liquidity: "-77", block: 9, log_index: 8, tx_hash: "0xabc" }]);
});

test("v2: liquidity from the pair's LP-token mint/burn just before the event (not the 1000 lock, not feeTo's mint)", () => {
  const TOKEN = "0x" + "77".repeat(20), FEE = "0x" + "88".repeat(20), Z = "0x" + "0".repeat(40);
  const tr = (at: string, from: string, to: string, v: bigint, i: number): LpLog => ({ address: at, topics: [TRANSFER, a(from), a(to)], data: "0x" + w(v), log_index: i });
  const minted = lpRows([tr(POOL, Z, FEE, 5n, 1), tr(POOL, Z, Z, 1000n, 2), tr(TOKEN, USER, POOL, 1n, 3), tr(POOL, Z, USER, 9000n, 4),
    { address: POOL, topics: [V2_MINT, a(NPM)], data: "0x" + w(1n) + w(2n), log_index: 6 }], 9, "0xabc");
  assert.deepEqual(minted, [{ pool: POOL, venue: 2, manager: POOL, owner: USER, nft: "", token_id: "0", tick_lower: 0, tick_upper: 0, salt: "",
    liquidity: "9000", block: 9, log_index: 6, tx_hash: "0xabc" }]);
  const burned = lpRows([tr(POOL, USER, POOL, 400n, 1), tr(POOL, POOL, Z, 400n, 2), tr(TOKEN, POOL, USER, 1n, 3),
    { address: POOL, topics: [V2_BURN, a(NPM), a(USER)], data: "0x" + w(1n) + w(2n), log_index: 5 }], 9, "0xabc");
  assert.deepEqual(burned.map((r) => [r.owner, r.liquidity, r.log_index]), [[USER, "-400", 5]]);
  // a Mint with no LP-token mint before it (a contract borrowing the signature) is not a row
  assert.deepEqual(lpRows([{ address: POOL, topics: [V2_MINT, a(NPM)], data: "0x" + w(1n) + w(2n), log_index: 1 }], 9, "0xabc"), []);
});

test("backfill: getLogs output grouped per tx, sorted by log index, so the NPM pairing holds", async () => {
  const { toRows } = await import("./tools/lp-backfill.ts");
  const g = (l: LpLog, tx: string) => ({ address: l.address, topics: l.topics, data: l.data, logIndex: "0x" + l.log_index.toString(16), transactionHash: tx, blockNumber: "0x9", blockHash: "0x", blockTimestamp: "0x10" });
  const rows = toRows([g(npm(NPM_INC, 42n, 500n, 5), "0xA"), g(mint(USER, 0n, 60n, 7n, 1), "0xB"), g(mint(NPM, -600n, 600n, 500n, 3), "0xA")]);
  assert.deepEqual(rows.map((r) => [r.tx_hash, r.token_id, r.time, r.block]), [["0xa", "42", 16, 9], ["0xb", "0", 16, 9]]);
});
