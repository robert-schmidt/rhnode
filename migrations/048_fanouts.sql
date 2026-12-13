-- ETH fan-outs (2026-12-13, the owner's go): one tx in which one contract sent ETH to five or more distinct addresses
-- (a disperser, multisend or airdrop contract), kept forever. The funding graph (native_edges) holds top-level transfers
-- only, so a wallet funded through a disperser has no funder there; this is that link. Narrow on purpose: the second
-- internal-ETH table kept beyond RAW_TTL_DAYS, after curve_payouts. A row per recipient: dst got `value` wei (all its
-- frames from src in the tx summed) from src, one of `n` recipients in the tx. Frames of failed txs are left out (callTracer
-- reports the calls inside a reverted tx without an error of their own: the depth-0 frame decides), as are frames with an
-- error, delegate/static calls, and sends to oneself.
-- Live: a view on raw_traces (a tx's frames are traced and inserted together). History: only what raw_traces still held on
-- 2026-12-13 (from 2026-11-29), replayed by running the view's SELECT per block range into fanout_edges. Rows may arrive
-- twice (view + replay): ReplacingMergeTree, read with FINAL.
CREATE TABLE IF NOT EXISTS fanout_edges (
  dst FixedString(42), src FixedString(42), tx_hash FixedString(66), block UInt64, tx_index UInt32, value UInt256, n UInt32, time DateTime
) ENGINE = ReplacingMergeTree ORDER BY (dst, block, tx_index, src);

-- the same rows by tx, for "who else got ETH from this call"
CREATE TABLE IF NOT EXISTS fanout_by_tx (
  dst FixedString(42), src FixedString(42), tx_hash FixedString(66), block UInt64, tx_index UInt32, value UInt256, n UInt32, time DateTime
) ENGINE = ReplacingMergeTree ORDER BY (tx_hash, src, dst);
CREATE MATERIALIZED VIEW IF NOT EXISTS mv_fanout_by_tx TO fanout_by_tx AS SELECT * FROM fanout_edges;

CREATE MATERIALIZED VIEW IF NOT EXISTS mv_fanout_edges TO fanout_edges AS
SELECT toFixedString(s.1, 42) AS dst, src, tx_hash, b AS block, ti AS tx_index, s.2 AS value, toUInt32(n) AS n, tm AS time FROM (
  SELECT tx_hash, src, any(b1) AS b, any(ti1) AS ti, any(tm1) AS tm, count() AS n, groupArray((to2, v)) AS sends FROM (
    SELECT tx_hash, `from` AS src, `to` AS to2, any(block) AS b1, any(tx_index) AS ti1, any(time) AS tm1, sum(value) AS v
    FROM (SELECT tx_hash, `from`, `to`, block, tx_index, time, depth, value, error, type,
                 max(depth = 0 AND error != '') OVER (PARTITION BY tx_hash) AS failed FROM raw_traces)
    WHERE failed = 0 AND depth > 0 AND type = 'CALL' AND value > 0 AND error = '' AND `to` != '' AND `to` != `from`
    GROUP BY tx_hash, src, to2)
  GROUP BY tx_hash, src HAVING n >= 5)
ARRAY JOIN sends AS s;
