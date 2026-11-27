import { test } from "node:test";
import assert from "node:assert/strict";
import { l1, l1Step } from "./l1.ts";

const reset = () => Object.assign(l1, { head: null, behind: null, on: false, bad: 0, moved: 0 });
let t = 0, h = 1_000;
const probe = (head: number | null, ref: number | null) => { t += 10_000; l1Step(head, ref, t); return l1.on; };

test("l1: off while syncing, on at the first probe at the head, off only after 3 bad ones in a row", () => {
  reset();
  assert.equal(probe(0, h), false); // snap sync: block 0
  assert.equal(probe(null, h), false); // not started
  assert.equal(probe(h, h), true);
  assert.equal(probe(null, h), true); // one missed answer
  assert.equal(probe(h, h + 2), true); // two blocks behind is still the head
  assert.equal(probe(h, h + 3), true);
  assert.equal(probe(h, h + 3), true);
  assert.equal(probe(h, h + 4), false); // behind for 30 s
  assert.equal(probe(h + 4, h + 4), true);
});

test("l1: a reference that fails keeps the last distance; a head that stops moving is caught without one", () => {
  reset();
  assert.equal(probe(++h, h), true);
  for (let i = 0; i < 11; i++) assert.equal(probe(h, null), true); // up to 110 s without a new block or a reference
  assert.equal(probe(h, null), true); // 120 s: the first bad probe
  assert.equal(probe(h, null), true);
  assert.equal(probe(h, null), false); // the third
});
