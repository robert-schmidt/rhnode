import { test } from "node:test";
import assert from "node:assert/strict";
import { ch, command, rows } from "../ch.ts";
import { KEPT_TRADES } from "./wallets.ts";

const skip = !(await ch.ping()).success && "no ClickHouse at CLICKHOUSE_URL"; // CI starts one
test("a wallet's trades are copied as they stand: a corrected one with its new worth, a duplicate once", { skip }, async () => {
  await command("DROP TABLE IF EXISTS ev_trades_copytest");
  await command(`CREATE TABLE ev_trades_copytest (block UInt64, tx_index UInt32, tx_hash String, time DateTime, wallet String, token String, side String, amount Int256,
    usd Float64, eth Float64, via String, keep UInt16, sign Int8, priced UInt8) ENGINE = MergeTree ORDER BY block`);
  const row = (token: string, usd: number, sign: number, keep = 1, priced = 1) => `(7, 1, '0xaa', '2027-01-01 00:00:00', 'w', '${token}', 'sell', -5, ${usd}, 0.5, 'swap', ${keep}, ${sign}, ${priced})`;
  await command(`INSERT INTO ev_trades_copytest VALUES ${[
    row("plain", 3, 1), row("raised", 26.034, 1), row("raised", 26.034, -1, 0), row("raised", 40.532, 1),
    row("twice", 9, 1), row("twice", 9, 1), row("twice", 9, -1, 0), row("unknown", 0, 1), row("unknown", 0, -1, 0), row("unknown", 0, 1, 1, 0)].join(", ")}`);
  const got = await rows<{ token: string; usd: number; sign: number; priced: number }>(
    `SELECT token, usd, sign, priced FROM (${KEPT_TRADES.replace("FROM ev_trades AS t", "FROM ev_trades_copytest AS t")}) ORDER BY token`, { w: "w" });
  await command("DROP TABLE ev_trades_copytest");
  assert.deepEqual(got, [{ token: "plain", usd: 3, sign: 1, priced: 1 }, { token: "raised", usd: 40.532, sign: 1, priced: 1 }, { token: "twice", usd: 9, sign: 1, priced: 1 }, { token: "unknown", usd: 0, sign: 1, priced: 0 }]);
});
