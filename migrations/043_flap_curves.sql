-- Flap's bonding curves (2026-11-29): a Flap token trades inside the portal until it goes to a DEX, with no contract of
-- its own. Its pool is an id under the portal, as a v4 pool's is under the PoolManager (src/chain/constants.ts
-- flapCurveId: the token left-padded to 32 bytes), venue 'curve'; its pools row comes from the portal's TokenQuoteSet
-- event of the launch tx (registry flap:TokenQuoteSet → ev_pools): token0 the token, token1 its quote (address(0) is
-- native ETH). The only 'curve' rows in ev_pools/hist_pools are these (a Pons curve's row comes from its launch,
-- migration 022), so the venue names the manager. Not `source = 'flap'`: the output's own `source` alias would shadow it.
ALTER TABLE mv_pools MODIFY QUERY
SELECT pool, venue,
  multiIf(venue = 'v4', '0x8366a39cc670b4001a1121b8f6a443a643e40951', venue = 'curve', '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09', pool) AS manager,
  token0, token1, fee, tick_spacing, hooks, if(venue = 'curve', '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09', '') AS factory,
  block AS created_block, time AS created_time, 'event' AS source, 1 AS verified, 1 AS ok, toUInt64(block) + 2199023255552 AS version
FROM ev_pools WHERE sign = 1;

ALTER TABLE mv_hist_pools_table MODIFY QUERY
SELECT pool, venue,
  multiIf(venue = 'v4', '0x8366a39cc670b4001a1121b8f6a443a643e40951', venue = 'curve', '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09', pool) AS manager,
  token0, token1, fee, tick_spacing, hooks, if(venue = 'curve', '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09', '') AS factory,
  block AS created_block, time AS created_time, 'event' AS source, 1 AS verified, 1 AS ok, toUInt64(block) + 2199023255552 AS version
FROM hist_pools WHERE sign = 1;

-- The curves launched since go-live: their TokenQuoteSet logs are kept (14,291 on 2026-11-29). Older ones come from the
-- node (src/tools/venue-repass.ts flap).
INSERT INTO pools
SELECT concat('0x', repeat('0', 24), substring(data, 27, 40)) AS pool, 'curve' AS venue, '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09' AS manager,
  concat('0x', substring(data, 27, 40)) AS token0, concat('0x', substring(data, 91, 40)) AS token1, 0 AS fee, 0 AS tick_spacing, '' AS hooks,
  '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09' AS factory, block AS created_block, time AS created_time, 'event' AS source, 1 AS verified, 1 AS ok,
  toUInt64(block) + 2199023255552 AS version
FROM kept_logs
WHERE address = '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09' AND topic0 = '0x3ceb902d3c555c21c3415b6aa839104b18e4825b2f8324011ff979089a507a8c'
  AND length(data) = 130 AND sign = 1;
