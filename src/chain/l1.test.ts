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

test("beacon: the first full answer wins; an error, no answer, or a 200 with blobs missing moves on", async () => {
  const { beaconGet } = await import("./l1.ts");
  const answers: Record<string, () => Response> = {};
  globalThis.fetch = (async (url: string) => answers[new URL(url).hostname]()) as unknown as typeof fetch;
  const list = ["http://own:5052/", "https://public.example/key"], blobs = "/eth/v1/beacon/blobs/9?versioned_hashes=0x01&versioned_hashes=0x02";
  const ok = (n: number) => () => new Response(JSON.stringify({ data: Array(n).fill("0x00") }));
  answers["public.example"] = ok(2);
  answers.own = ok(2);
  assert.equal((await beaconGet(list, blobs)).body, '{"data":["0x00","0x00"]}');
  const stat = [{ ok: 0, miss: 0 }, { ok: 0, miss: 0 }];
  answers.own = ok(1); // one of the two blobs
  assert.equal(JSON.parse((await beaconGet(list, blobs, stat)).body).data.length, 2);
  answers.own = () => new Response("syncing", { status: 404 });
  assert.equal((await beaconGet(list, blobs, stat)).status, 200);
  answers.own = () => { throw new Error("refused"); };
  assert.equal((await beaconGet(list, blobs, stat)).status, 200);
  assert.deepEqual(stat, [{ ok: 0, miss: 3 }, { ok: 3, miss: 0 }]);
  answers.own = ok(0); // not a blob read: any 200 is an answer
  assert.equal((await beaconGet(list, "/eth/v1/beacon/genesis")).body, '{"data":[]}');
  answers["public.example"] = () => new Response("gone", { status: 404 }); // nobody has them: Nitro sees the last answer
  assert.equal((await beaconGet(list, blobs)).status, 404);
});
