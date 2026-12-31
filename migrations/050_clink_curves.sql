-- Clink's bonding curves (2026-12-31), decoded like hood.fun's (044): a curve launch also makes the curve's pools row, its id
-- under ClinkCurve (constants.ts clinkCurveId), so both views name that contract as manager and factory. Else as 044 has them.
ALTER TABLE mv_pools MODIFY QUERY
SELECT pool, venue,
  multiIf(venue = 'v4', '0x8366a39cc670b4001a1121b8f6a443a643e40951', venue != 'curve', pool, src = 'flap', '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09',
    src = 'hood-fun', '0x5fcc1df0dc020cf454e742e9a8ae2554c37a452c', src = 'clink', '0xabefcd24f878ac7afba9de9374ca0ed4fb45d275', pool) AS manager,
  token0, token1, fee, tick_spacing, hooks,
  multiIf(venue != 'curve', '', src = 'flap', '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09', src = 'hood-fun', '0x5fcc1df0dc020cf454e742e9a8ae2554c37a452c', src = 'clink', '0xabefcd24f878ac7afba9de9374ca0ed4fb45d275', '') AS factory,
  block AS created_block, time AS created_time, 'event' AS source, 1 AS verified, 1 AS ok, toUInt64(block) + 2199023255552 AS version
FROM (SELECT * EXCEPT (source), source AS src FROM ev_pools WHERE sign = 1);

ALTER TABLE mv_hist_pools_table MODIFY QUERY
SELECT pool, venue,
  multiIf(venue = 'v4', '0x8366a39cc670b4001a1121b8f6a443a643e40951', venue != 'curve', pool, src = 'flap', '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09',
    src = 'hood-fun', '0x5fcc1df0dc020cf454e742e9a8ae2554c37a452c', src = 'clink', '0xabefcd24f878ac7afba9de9374ca0ed4fb45d275', pool) AS manager,
  token0, token1, fee, tick_spacing, hooks,
  multiIf(venue != 'curve', '', src = 'flap', '0x26605f322f7ff986f381bb9a6e3f5dab0beaeb09', src = 'hood-fun', '0x5fcc1df0dc020cf454e742e9a8ae2554c37a452c', src = 'clink', '0xabefcd24f878ac7afba9de9374ca0ed4fb45d275', '') AS factory,
  block AS created_block, time AS created_time, 'event' AS source, 1 AS verified, 1 AS ok, toUInt64(block) + 2199023255552 AS version
FROM (SELECT * EXCEPT (source), source AS src FROM hist_pools WHERE sign = 1);
