import { test } from "node:test";
import assert from "node:assert/strict";
import { corrections } from "./trades-refill.ts";

const row = { block: "5", tx_index: 1, tx_hash: "0xaa", time: "2027-01-01 00:00:00", wallet: "0xw", token: "0xt", side: "sell" as const, amount: "-9", usd: 26, eth: 1, priced: 1, via: "swap", keep: 1, sign: 1 };

test("a trade worth more now is taken back and written again; a missing one is added", () => {
  const now = { ...row, usd: 40, keep: 0 };
  assert.deepEqual(corrections([{ ...row, n: 1 }], [now, { ...row, token: "0xu", usd: 7 }], new Set(["0xaa:0xw:0xt"])),
    [{ ...row, keep: 0, sign: -1 }, { ...now, keep: 1 }, { ...row, token: "0xu", usd: 7 }]);
});

test("nothing for the same worth within 0.2%, an unknown one, a Relay fill, another amount, or a key stored twice", () => {
  const o = { ...row, n: 1 }, k = new Set<string>();
  for (const t of [row, { ...row, usd: 25.96 }, { ...row, usd: 0, priced: 0 }, { ...row, usd: 90, via: "relay" }, { ...row, usd: 90, amount: "-8" }]) assert.deepEqual(corrections([o], [t], k), []);
  assert.deepEqual(corrections([{ ...o, n: 2 }], [{ ...row, usd: 90 }], k), []);
  assert.equal(corrections([o], [{ ...row, usd: 25.74 }], k).length, 2); // a pool's fee of 1%
});

test("a coin that only passed through had the whole route's worth: taken back and written with its own", () => {
  const now = { ...row, usd: 0.1 };
  assert.deepEqual(corrections([{ ...row, n: 1 }], [now], new Set()), [{ ...row, keep: 0, sign: -1 }, now]);
});
