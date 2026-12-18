import { test } from "node:test";
import assert from "node:assert/strict";
import { nitro } from "./nitro.ts";
import { upstream } from "./upstream.ts";

test("upstream: a node that isn't synced still answers for the blocks it has", async () => {
  const hosts: string[] = [];
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    const { method } = JSON.parse(init.body);
    if (method === "eth_blockNumber") return new Promise<Response>(() => {}); // the probe never answers: the head is ours to set
    hosts.push(new URL(url).host);
    return new Response('{"result":{}}');
  }) as typeof fetch;
  const rpc = upstream([{ url: "http://nitro:8547", rps: 100 }, { url: "http://public.example", rps: 100 }]);
  Object.assign(nitro, { head: 1_000, since: 0 });
  await rpc.call("eth_getBlockByNumber", ["0x3e8", true]); // 1,000: the node has it
  await rpc.call("eth_getBlockByNumber", ["0x3e9", true]); // 1,001: not yet
  await rpc.call("eth_getBlockByHash", [`0x${"ab".repeat(32)}`, true]);
  assert.deepEqual(hosts, ["nitro:8547", "public.example", "public.example"]);
});

test("upstream: a flooded node fails over once its concurrency cap is hit", async () => {
  const hosts: string[] = [];
  const pending: ((v: Response) => void)[] = [];
  globalThis.fetch = (async (url: string) => {
    const host = new URL(url).host;
    hosts.push(host);
    if (host === "nitro:8547") return new Promise<Response>((resolve) => pending.push(resolve)); // held open: a slow node
    return new Response('{"result":"0x1"}');
  }) as typeof fetch;
  Object.assign(nitro, { since: 1, head: 999_999, behind: 0, bad: 0, moved: Date.now() }); // synced: only the cap should turn it away
  const inflight = new Int32Array(new SharedArrayBuffer(4));
  const rpc = upstream([{ url: "http://nitro:8547", rps: 1000 }, { url: "http://public.example", rps: 1000 }], { maxInflight: 2, inflight });

  const p1 = rpc.forward("eth_getLogs", [{}]);
  const p2 = rpc.forward("eth_getLogs", [{}]);
  assert.equal(rpc.nodeInflight(), 2, "two calls should be holding the node's slots");

  const r3 = await rpc.forward("eth_getLogs", [{}]); // the node is full: this one must fail over to the public endpoint
  assert.equal(hosts.at(-1), "public.example");
  assert.deepEqual(r3, { result: "0x1" });

  pending.splice(0).forEach((resolve) => resolve(new Response('{"result":"0x2"}')));
  await Promise.all([p1, p2]);
  assert.equal(rpc.nodeInflight(), 0, "released once the slow calls finish");
});

test("upstream: a lagging public endpoint's null isn't final while our node can still answer", async () => {
  const hosts: string[] = [];
  let hold!: (v: Response) => void;
  globalThis.fetch = (async (url: string, init: { body: string }) => {
    const host = new URL(url).host, { method } = JSON.parse(init.body);
    hosts.push(`${host} ${method}`);
    if (host !== "nitro:8547") return new Response('{"result":null}'); // a few blocks behind: hasn't seen the tx
    if (method === "eth_getLogs") return new Promise<Response>((r) => (hold = r)); // holds the node's only slot
    return new Response('{"result":{"hash":"0xt"}}');
  }) as typeof fetch;
  Object.assign(nitro, { since: 1, head: 999_999, behind: 0, bad: 0, moved: Date.now() });
  const rpc = upstream([{ url: "http://nitro:8547", rps: 1000 }, { url: "http://public.example", rps: 1000 }], { maxInflight: 1, inflight: new Int32Array(new SharedArrayBuffer(4)) });
  const busy = rpc.forward("eth_getLogs", [{}]);
  const tx = rpc.forward("eth_getTransactionByHash", ["0xt"]); // node full: the public one answers null first
  await new Promise((r) => setTimeout(r, 50));
  hold(new Response('{"result":[]}'));
  assert.deepEqual(await tx, { result: { hash: "0xt" } });
  await busy;
  assert.deepEqual(hosts.filter((h) => h.endsWith("ByHash")), ["public.example eth_getTransactionByHash", "nitro:8547 eth_getTransactionByHash"]);
  // without a node of our own (lite), a null is still the answer, at once
  globalThis.fetch = (async () => new Response('{"result":null}')) as typeof fetch;
  assert.deepEqual(await upstream([{ url: "http://public.example", rps: 1000 }]).forward("eth_getTransactionByHash", ["0xt"]), { result: null });
});

test("upstream: a reserved slot keeps the priority key served when everyone else saturates the rest", async () => {
  const hosts: string[] = [];
  const pending: ((v: Response) => void)[] = [];
  globalThis.fetch = (async (url: string) => {
    const host = new URL(url).host;
    hosts.push(host);
    if (host === "nitro:8547") return new Promise<Response>((resolve) => pending.push(resolve));
    return new Response('{"result":"0x1"}');
  }) as typeof fetch;
  Object.assign(nitro, { since: 1, head: 999_999, behind: 0, bad: 0, moved: Date.now() });
  const inflight = new Int32Array(new SharedArrayBuffer(4));
  const reservedInflight = new Int32Array(new SharedArrayBuffer(4));
  const rpc = upstream([{ url: "http://nitro:8547", rps: 1000 }, { url: "http://public.example", rps: 1000 }], {
    maxInflight: 3, inflight, reservedCap: 1, reservedInflight, priorityKey: "priority-caller",
  });

  const g1 = rpc.forward("eth_getLogs", [{}]); // fills the general pool (maxInflight - reservedCap = 2)
  const g2 = rpc.forward("eth_getLogs", [{}]);
  await new Promise((r) => setTimeout(r, 20)); // let both land on nitro before the priority call races them
  assert.equal(rpc.nodeInflight(), 2, "general pool full");

  const p1 = rpc.forward("eth_getLogs", [{}], "priority-caller"); // general is full, but the priority key's own slot is still free
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(hosts.filter((h) => h === "nitro:8547").length, 3, "the priority call still reached the node");
  assert.equal(rpc.nodeReserved(), 1);
  assert.equal(rpc.nodeInflight(), 3, "node is now at the hard ceiling");

  const overflow = await rpc.forward("eth_getLogs", [{}], "priority-caller"); // reserved AND general both full: even the priority key spills over
  assert.equal(hosts.at(-1), "public.example");
  assert.deepEqual(overflow, { result: "0x1" });

  pending.splice(0).forEach((resolve) => resolve(new Response('{"result":"0x2"}')));
  await Promise.all([g1, g2, p1]);
  assert.equal(rpc.nodeInflight(), 0);
  assert.equal(rpc.nodeReserved(), 0);
});

test("upstream: two clients on one budget spend it together", async () => {
  globalThis.fetch = (async () => new Response('{"result":"0x1"}')) as unknown as typeof fetch;
  const list = [{ url: "http://public.example", rps: 4 }], budget = new Float64Array(new SharedArrayBuffer(16));
  const a = upstream(list, { budget }), b = upstream(list, { budget });
  const t0 = Date.now();
  for (let i = 0; i < 4; i++) await (i % 2 ? a : b).call("eth_chainId", []); // the 4 tokens it starts with
  assert.ok(Date.now() - t0 < 100);
  await a.call("eth_chainId", []); // the 5th waits for a refill (250 ms at 4 a second), whichever client asks
  assert.ok(Date.now() - t0 >= 150, `the 5th call came after ${Date.now() - t0} ms`);
});
