-- token_markets.curve_at: when the token's curve was first found (ms), kept by every later look that finds the same
-- curve (src/discovery.ts curveAt). curve_payouts' by-address read took "markets with a newer version" for new curves,
-- but every look writes a new version: each known curve's whole history was read again at every look (2026-11-28:
-- 270 reads an hour of 28M rows each, to write ~50 rows the block-range steps write anyway). Rows from before this
-- column read as curve_at = version, what the old rule went by, so the cursor (ctl_cursors 'payouts_markets') carries on
-- where it was and no curve is skipped or read twice at the switch.
ALTER TABLE token_markets ADD COLUMN IF NOT EXISTS curve_at UInt64 DEFAULT if(curve != '', version, 0);
