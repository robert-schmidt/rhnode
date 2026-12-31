// The registry, tested against REAL captured logs (fixtures/logs.json — every
// entry pulled from the live chain / canonical Blockscout on 2026-08-09), not
// hand-invented payloads. If a signature, an indexed flag or a topic0 is
// wrong, decoding real data is what catches it.
//
// Fault-injection log:
// - flipped an indexed flag on hoodfun TokenCreated → decode test failed ✓
// - typo'd ponsv2 TokenLaunched topic0 → registry import threw (self-check) ✓
// - swapped token0/token1 in tokenSideOf → quote-side test failed ✓
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { curvePool, decodeChainLog, registryEntries, tokenSideOf, type RawLog } from "./registry.ts";
import { NATIVE_ETH, WETH, clinkCurveId, flapCurveId } from "./constants.ts";

const fixtures = JSON.parse(readFileSync(new URL("./fixtures/logs.json", import.meta.url), "utf8")) as Record<string, RawLog[]>;

test("every registry entry's ABI computes to its pinned observed topic0", () => {
  // The registry throws at import if not — this asserts the import survived
  // AND stays meaningful if that boot check is ever weakened.
  for (const e of registryEntries) assert.equal(e.topic0.length, 66, `${e.key}: malformed topic0`);
  assert.ok(registryEntries.length >= 12, "registry lost entries");
});

test("every fixture decodes through the registry to a sane normalized event", () => {
  let decoded = 0;
  for (const [name, logs] of Object.entries(fixtures)) {
    for (const log of logs) {
      const d = decodeChainLog(log);
      assert.ok(d, `${name}: registry did not claim a log it must own (address+topic0 lookup failed)`);
      decoded++;
      const ev = d!.event;
      if (ev.kind === "pool") {
        assert.match(ev.token0, /^0x[0-9a-f]{40}$/, `${name}: token0`);
        assert.match(ev.token1, /^0x[0-9a-f]{40}$/, `${name}: token1`);
      } else {
        assert.match(ev.token, /^0x[0-9a-f]{40}$/, `${name}: token address missing or not lowercased`);
      }
      if (ev.kind === "launch") {
        assert.ok(ev.source.length > 0, `${name}: launch without source`);
        assert.match(ev.deployer, /^0x[0-9a-f]{40}$/, `${name}: deployer`);
      }
    }
  }
  assert.ok(decoded >= 20, `expected ≥20 fixture logs, decoded ${decoded}`);
});

test("fixture spot-checks: the decoders read the right fields", () => {
  const bags = decodeChainLog(fixtures.bags_TokenCreated[0])!;
  assert.equal(bags.event.kind, "launch");
  if (bags.event.kind === "launch") {
    assert.equal(bags.event.source, "bags");
    assert.match(bags.event.poolId!, /^0x[0-9a-f]{64}$/, "bags launch carries the v4 poolId at creation");
    assert.ok(bags.event.symbol!.length > 0, "bags TokenCreated carries the symbol");
  }
  const mig = decodeChainLog(fixtures.hoodfun_Migrated[0])!;
  assert.equal(mig.event.kind, "migration");
  if (mig.event.kind === "migration") {
    assert.equal(mig.event.poolKind, "v2");
    assert.match(mig.event.pool!, /^0x[0-9a-f]{40}$/, "hoodfun migration names the v2 pair");
  }
  const v4 = decodeChainLog(fixtures.univ4_Initialize[0])!;
  assert.equal(v4.event.kind, "pool");
  if (v4.event.kind === "pool") {
    assert.match(v4.event.poolId!, /^0x[0-9a-f]{64}$/, "v4 pools are bytes32 ids, not contracts");
    assert.match(v4.event.hooks!, /^0x[0-9a-f]{40}$/);
  }
});

test("a log the registry does not claim returns null, never a crash", () => {
  const alien: RawLog = {
    ...fixtures.univ2_PairCreated[0],
    address: "0x000000000000000000000000000000000000dead",
  };
  assert.equal(decodeChainLog(alien), null);
});

test("tokenSideOf picks the non-quote side and refuses non-quote pools", () => {
  const t = "0x1111111111111111111111111111111111111111";
  assert.deepEqual(tokenSideOf(t, WETH), { token: t, quote: WETH });
  assert.deepEqual(tokenSideOf(WETH, t), { token: t, quote: WETH });
  // Two random tokens: not a launch — we do not invent memecoins.
  assert.equal(tokenSideOf(t, "0x2222222222222222222222222222222222222222"), null);
});

test("curvePool: a hood.fun or Bags launch (real logs) names the curve its trades are priced on", () => {
  const ev = (k: string) => decodeChainLog(fixtures[k][0])!.event;
  const h = ev("hoodfun_TokenCreated"), b1 = ev("bags_TokenCreated"), b2 = ev("bags2_TokenCreated");
  assert.ok(h.kind === "launch" && b1.kind === "launch" && b2.kind === "launch");
  assert.deepEqual(curvePool(h), { pool: flapCurveId(h.token), quote: NATIVE_ETH }); // an id under the launchpad
  assert.match(b1.curve!, /^0x[0-9a-f]{40}$/); // the first factory's event names the curve in a topic
  assert.deepEqual(curvePool(b1), { pool: b1.curve, quote: NATIVE_ETH });
  const b0 = ev("bags0_TokenCreated"); // the earliest factory: RODROHOOD, whose curve's trades had no pools row
  assert.ok(b0.kind === "launch" && b0.source === "bags" && b0.symbol === "RODROHOOD");
  assert.deepEqual(curvePool(b0), { pool: "0x1d0012283da65d267e111f2fd7d3c3f0155d5b17", quote: NATIVE_ETH });
  // the second factory's: its quote token, native ETH when that is WETH (the curve takes and pays ETH)
  assert.deepEqual(curvePool(b2), { pool: b2.curve, quote: b2.pairToken === WETH ? NATIVE_ETH : b2.pairToken });
  assert.equal(curvePool(ev("ponsv2_TokenLaunched")), null); // its row comes from kept_launches
  assert.equal(curvePool(ev("flap_TokenCreated")), null); // its row comes from TokenQuoteSet
});

test("Clink: a curve launch names its curve and its quote, a v4 or v3 launch its pool and no curve; a sold-out curve lists into the v2 pair", () => {
  const ev = (k: string) => decodeChainLog(fixtures[k][0])!.event, c = ev("clink_CurveLaunched"), v4 = ev("clinkv4_TokenLaunched"), v3 = ev("clinkv3_TokenLaunched");
  assert.ok(c.kind === "launch" && v4.kind === "launch" && v3.kind === "launch");
  assert.equal(c.symbol, "TESTV2");
  assert.deepEqual(curvePool(c), { pool: clinkCurveId(c.token), quote: NATIVE_ETH });
  assert.equal(curvePool({ ...c, pairToken: WETH })!.quote, WETH); // the quote as the launch names it
  assert.equal(curvePool(v4), null); assert.equal(curvePool(v3), null);
  assert.match(v4.poolId!, /^0x[0-9a-f]{64}$/); assert.equal(v3.pool, "0x12d640a468116575c3fed023dbca711a82606c51");
  // CurveClosed and CurveListed as the contract emits them (simulated on our node, 2026-12-31: none has happened yet)
  const log = (topics: string[], data: string) => decodeChainLog({ ...fixtures.clink_CurveLaunched[0], topics, data } as RawLog)!.event;
  assert.deepEqual(log(["0x7af3bd9259c7bc9a2357d79512d0010fa7c7db320399e52280e157a6d725b624", "0x000000000000000000000000fc9d24cd983faf1819861e843a6de42a8cb11727"], "0x0000000000000000000000000000000000000000000000003782dace9d900000"), { kind: "graduated", source: "clink", token: c.token });
  assert.deepEqual(log(["0x60270c0c1adf3d9172273d4d61f897bfda68781a618a4d12e8f0b41811fcd0d0", "0x000000000000000000000000fc9d24cd983faf1819861e843a6de42a8cb11727", "0x0000000000000000000000003737fe9cdb3a54d652bdc76c7a29c07089f4a1c6", "0x00000000000000000000000051e0000000000000000000000000000000005e12"], "0x00000000000000000000000000000000000000000000000036f4bf04de8c0000000000000000000000000000000000000000000000a3c82181f27fca8600000000000000000000000000000000000000000000000001a784379d99db420000000000000000000000000000000000000000000000000005edf5e22ea4eba8a0d90000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000008e1bc9bf040000"),
    { kind: "migration", source: "clink", token: c.token, pool: "0x3737fe9cdb3a54d652bdc76c7a29c07089f4a1c6", poolKind: "v2" }); // the pair its launch had named
});
