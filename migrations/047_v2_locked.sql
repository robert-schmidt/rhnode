-- v2 pair tokens (2026-12-02, projector isComplete): the first mint locks MINIMUM_LIQUIDITY (1000) at address(0) as a
-- Transfer from 0x0 to 0x0, which nets to nothing in agg_balances, so a pair's totalSupply is minted + 1000 and its
-- holders were never "complete" (35,180 of 35,404 pairs). The projector counts the 1000 from now on; this marks the
-- pairs it already projected, from their stored supply (re-checked on chain the next time each is projected).
-- Filtered in a subquery: REPLACE's `1 AS complete` would make the WHERE's `complete = 0` read 1 (the alias trap; as
-- first written it matched nothing on 2026-12-02 and was run by hand in this form).
INSERT INTO serve_tokens
SELECT * REPLACE (1 AS complete, toUInt64(toUnixTimestamp64Milli(now64())) AS version)
FROM (SELECT * FROM serve_tokens FINAL
  WHERE complete = 0 AND minted > 0 AND toInt256(total_supply) = minted + 1000
    AND token IN (SELECT pool FROM pools FINAL WHERE venue = 'v2'));
