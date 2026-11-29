-- hood.fun's and Bags' bonding curves (2026-11-29), decoded like Flap's (043): a launch of theirs also makes the curve's
-- pools row (ingest decode.ts registryRow, registry.ts curvePool), venue 'curve' in ev_pools / hist_pools with the
-- launchpad as source. So the venue alone no longer names the manager: a Flap curve is an id under the portal, a hood.fun
-- curve the same id under its launchpad, a Bags curve its own contract (manager = pool, as a Pons curve's row has it).
-- The source column is read in a subquery under another name: the output's own `source` alias would shadow it.
-- Tested on scratch tables (a v4, a v3 and one curve row of each launchpad, one with sign -1).
ALTER TABLE mv_pools MODIFY QUERY
SELECT pool, venue,
  multiIf(venue = 'v4', '0x8366a39cc670b4001a1121b8f6a443a643e40951', venue != 'curve', pool, src = 'flap', '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09',
    src = 'hood-fun', '0x5fcc1df0dc020cf454e742e9a8ae2554c37a452c', pool) AS manager,
  token0, token1, fee, tick_spacing, hooks,
  multiIf(venue != 'curve', '', src = 'flap', '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09', src = 'hood-fun', '0x5fcc1df0dc020cf454e742e9a8ae2554c37a452c', '') AS factory,
  block AS created_block, time AS created_time, 'event' AS source, 1 AS verified, 1 AS ok, toUInt64(block) + 2199023255552 AS version
FROM (SELECT * EXCEPT (source), source AS src FROM ev_pools WHERE sign = 1);

ALTER TABLE mv_hist_pools_table MODIFY QUERY
SELECT pool, venue,
  multiIf(venue = 'v4', '0x8366a39cc670b4001a1121b8f6a443a643e40951', venue != 'curve', pool, src = 'flap', '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09',
    src = 'hood-fun', '0x5fcc1df0dc020cf454e742e9a8ae2554c37a452c', pool) AS manager,
  token0, token1, fee, tick_spacing, hooks,
  multiIf(venue != 'curve', '', src = 'flap', '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09', src = 'hood-fun', '0x5fcc1df0dc020cf454e742e9a8ae2554c37a452c', '') AS factory,
  block AS created_block, time AS created_time, 'event' AS source, 1 AS verified, 1 AS ok, toUInt64(block) + 2199023255552 AS version
FROM (SELECT * EXCEPT (source), source AS src FROM hist_pools WHERE sign = 1);
