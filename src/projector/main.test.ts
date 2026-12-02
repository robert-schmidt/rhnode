import { test } from "node:test";
import assert from "node:assert/strict";
import { dueTokens } from "./main.ts";

test("dueTokens: a big token waits 5 min between projections, the rest go every tick", () => {
  const big = new Map([["0xweth", 1_000_000]]);
  assert.deepEqual(dueTokens(["0xweth", "0xmeme"], big, 1_000_000 + 60_000), ["0xmeme"]);
  assert.deepEqual(dueTokens(["0xweth", "0xmeme"], big, 1_000_000 + 300_000), ["0xweth", "0xmeme"]);
});

test("isComplete: minted = supply; a v2 pair also with MINIMUM_LIQUIDITY locked at 0x0; never without a supply", async () => {
  const { isComplete } = await import("./main.ts");
  assert.equal(isComplete(5000n, 5000n, false), true);
  assert.equal(isComplete(4000n, 5000n, false), false);
  assert.equal(isComplete(4000n, 5000n, true), true);
  assert.equal(isComplete(3999n, 5000n, true), false);
  assert.equal(isComplete(0n, 0n, true), false);
  assert.equal(isComplete(5000n, null, false), false);
});
