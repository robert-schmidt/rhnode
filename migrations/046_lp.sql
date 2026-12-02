-- Liquidity positions, forever (2026-12-02, src/lp.ts): every v3 Mint/Burn and v4 ModifyLiquidity as a signed
-- liquidity delta per position, so "who could pull this pool's liquidity" is a sum over one pool's rows
-- (/v1/pools/{pool}/lp). v3 rows minted through a position manager carry its address (nft) and tokenId; a v4 row's
-- tokenId is its salt when the owner is a PositionManager. Ingest writes it (decodeBlock); below the first block it
-- wrote, src/tools/lp-backfill.ts walks the node back to genesis and moves ctl_cursors 'lp' (complete from there up).
-- Not partitioned by time and no TTL: one pool's rows sit together. Reorgs delete the dropped blocks' rows (reorg.ts).
CREATE TABLE IF NOT EXISTS lp_events (
  pool String, venue UInt8, manager FixedString(42), owner FixedString(42), nft String, token_id UInt256,
  tick_lower Int32, tick_upper Int32, salt String, liquidity Int256,
  block UInt64, log_index UInt32, tx_hash FixedString(66), time DateTime, sign Int8
) ENGINE = MergeTree ORDER BY (pool, block, log_index)
SETTINGS non_replicated_deduplication_window = 10000;
