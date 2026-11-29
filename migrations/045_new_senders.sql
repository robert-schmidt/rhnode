-- First-time senders per hour (2026-11-29, for /v1/chain/hourly's new_senders: how many wallets start transacting). A
-- wallet's first tx is its nonce 0 tx, so the hourly view counts those (user tx types only: Arbitrum's deposit and
-- retryable types are always nonce 0). Measured on three hours of 2026-11-29: 318 / 1,044 / 16,631, against 319 / 1,044 /
-- 16,631 first txs with nonce 0 in agg_wallet_first, and 323 / 1,047 / 16,943 first txs of any nonce: the 0.4-2% it
-- misses are wallets whose nonce an EIP-7702 authorization raised before they sent anything (154,893 of 20.8M wallets).
-- Not read from agg_wallet_first per request: finding each wallet's first tx reads all 20.8M (13 s).
ALTER TABLE agg_chain_hourly ADD COLUMN IF NOT EXISTS new_senders SimpleAggregateFunction(sum, Int64);

ALTER TABLE mv_chain_hourly_txs MODIFY QUERY
SELECT toStartOfHour(time) AS hour, sum(sign) AS txs, sumIf(sign, status = 0) AS failed, sumIf(sign, created != '') AS creates,
  sum(toInt256(gas_used) * effective_gas_price * sign) AS fees,
  quantilesTDigestStateIf(0.1, 0.5, 0.9)(effective_gas_price, sign = 1) AS gas_price, uniqStateIf(`from`, sign = 1) AS senders,
  sumIf(sign, nonce = 0 AND type IN (0, 1, 2, 4)) AS new_senders
FROM raw_txs WHERE type != 106 GROUP BY hour;

-- Every hour so far, from each wallet's first tx (genesis on: the history pass wrote them, migration 017). Ingest runs
-- migrations before it writes, so no tx is counted here and by the view; the token drops a second run of this insert.
INSERT INTO agg_chain_hourly (hour, new_senders) SETTINGS insert_deduplication_token = '045-new-senders'
SELECT toStartOfHour(f.4) AS hour, count() AS new_senders FROM (SELECT wallet, min(first) AS f FROM agg_wallet_first GROUP BY wallet) WHERE f.3 = 0 GROUP BY hour;
