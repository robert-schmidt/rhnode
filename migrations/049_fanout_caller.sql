-- Fan-outs, the caller (2026-12-13): the tx's signer (the depth-0 frame's `from`) on every fan-out row. A public
-- multisend contract is used by thousands of unrelated wallets (one had 1,604 callers in 14 days), so the contract is
-- no tie between its recipients; the signer who sent the call is. agg_fanout_caller: how many distinct wallets and txs a
-- caller has paid through any fan-out (a hub of thousands is a platform or a bot's payout wallet, not one operator).
-- Rows written before this migration have caller '' until the replay over raw_traces rewrites them (same key, replaced).
ALTER TABLE fanout_edges ADD COLUMN IF NOT EXISTS caller String DEFAULT '';
ALTER TABLE fanout_by_tx ADD COLUMN IF NOT EXISTS caller String DEFAULT '';

CREATE TABLE IF NOT EXISTS agg_fanout_caller (
  caller String, peers AggregateFunction(uniq, FixedString(42)), txs AggregateFunction(uniq, FixedString(66)), first_block SimpleAggregateFunction(min, UInt64)
) ENGINE = AggregatingMergeTree ORDER BY caller;
CREATE MATERIALIZED VIEW IF NOT EXISTS mv_agg_fanout_caller TO agg_fanout_caller AS
SELECT caller, uniqState(dst) AS peers, uniqState(tx_hash) AS txs, min(block) AS first_block FROM fanout_edges WHERE caller != '' GROUP BY caller;

ALTER TABLE mv_fanout_by_tx MODIFY QUERY SELECT dst, src, tx_hash, block, tx_index, value, n, time, caller FROM fanout_edges;

ALTER TABLE mv_fanout_edges MODIFY QUERY
SELECT toFixedString(s.1, 42) AS dst, src, tx_hash, b AS block, ti AS tx_index, s.2 AS value, toUInt32(n) AS n, tm AS time, sg AS caller FROM (
  SELECT tx_hash, src, any(b1) AS b, any(ti1) AS ti, any(tm1) AS tm, any(sg1) AS sg, count() AS n, groupArray((to2, v)) AS sends FROM (
    SELECT tx_hash, `from` AS src, `to` AS to2, any(block) AS b1, any(tx_index) AS ti1, any(time) AS tm1, any(signer) AS sg1, sum(value) AS v
    FROM (SELECT tx_hash, `from`, `to`, block, tx_index, time, depth, value, error, type,
                 max(depth = 0 AND error != '') OVER (PARTITION BY tx_hash) AS failed,
                 max(if(depth = 0, `from`, '')) OVER (PARTITION BY tx_hash) AS signer FROM raw_traces)
    WHERE failed = 0 AND depth > 0 AND type = 'CALL' AND value > 0 AND error = '' AND `to` != '' AND `to` != `from`
    GROUP BY tx_hash, src, to2)
  GROUP BY tx_hash, src HAVING n >= 5)
ARRAY JOIN sends AS s;
