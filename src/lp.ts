// Liquidity positions, forever (2026-12-02, migration 046): who could pull a pool's liquidity. Every v3 Mint/Burn and v4
// ModifyLiquidity (and v2 pair Mint/Burn since 2026-12-18, venue 2, not backfilled) becomes one lp_events row (a signed liquidity delta per position), so a position's liquidity now is a
// sum over its rows. A v3 position held through a NonfungiblePositionManager (NPM) shows the NPM as its owner in the pool's
// event: the NPM's own IncreaseLiquidity/DecreaseLiquidity right after it, in the same tx and for the same liquidity,
// names the tokenId, so the row carries both (nft = the NPM). A v4 PositionManager puts its tokenId in the salt. Who holds
// a tokenId now is asked at read time (ownerOf), not indexed: only the positions that still hold liquidity need it.
// PURE: ingest (decodeBlock) and the backfill (tools/lp-backfill.ts) both go through lpRows.

export const V4_MODIFY = "0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec"; // ModifyLiquidity(bytes32,address,int24,int24,int256,bytes32)
export const V3_MINT = "0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde"; // Mint(address,address,int24,int24,uint128,uint256,uint256)
export const V3_BURN = "0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c"; // Burn(address,int24,int24,uint128,uint256,uint256)
export const NPM_INC = "0x3067048beee31b25b2f1681f88dac838c8bba36af25bfb2b7cf7473a5847e35f"; // IncreaseLiquidity(uint256,uint128,uint256,uint256)
export const NPM_DEC = "0x26f6a048ee9138f2c0ce266f322cb99228e8d619ae2bff30c67f8dcf9d2377b4"; // DecreaseLiquidity(uint256,uint128,uint256,uint256)
export const V2_MINT = "0x4c209b5fc8ad50758f13e2e1088ba56a560dff690a1c6fef26394f4c03821c4f"; // Mint(address,uint256,uint256)
export const V2_BURN = "0xdccd412f0b1252819cb1fd330b93224ca42612892bb3f4f789976e6d81936496"; // Burn(address,uint256,uint256,address)
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ZERO = "0x" + "0".repeat(64);
export const LP_TOPICS = [V4_MODIFY, V3_MINT, V3_BURN, NPM_INC, NPM_DEC, V2_MINT, V2_BURN];

export type LpLog = { address: string; topics: string[]; data: string; log_index: number };
export type LpRow = {
  pool: string; venue: 2 | 3 | 4; manager: string; owner: string; nft: string; token_id: string;
  tick_lower: number; tick_upper: number; salt: string; liquidity: string; block: number; log_index: number; tx_hash: string;
};

const word = (data: string, i: number) => data.slice(2 + 64 * i, 66 + 64 * i) || "0";
const uint = (hex: string) => BigInt("0x" + hex);
const int = (hex: string) => { const v = uint(hex); return v >= 1n << 255n ? v - (1n << 256n) : v; };
const addr = (topic: string) => "0x" + topic.slice(26);
// Ticks outside int24's usable range mean a contract that only borrows the event's signature (one at block 72,045,221
// had a tick of 1.4e48, 2026-12-02): not a pool, so not a row.
const TICK = 887272;
const tick = (hex: string) => { const v = int(hex); return v >= -TICK && v <= TICK ? Number(v) : null; };

/** PURE. One tx's logs (lower-case hex, in log order) → its lp_events rows. Zero-liquidity events (a v3 burn(0) that only
 *  settles fees) are left out: they move nothing. */
export function lpRows(logs: LpLog[], block: number, tx_hash: string): LpRow[] {
  const out: (Omit<LpRow, "liquidity"> & { liq: bigint })[] = [];
  const base = { block, tx_hash, nft: "", token_id: "0" };
  for (const [i, l] of logs.entries()) {
    const [t0, t1, t2, t3] = l.topics;
    if (t0 === V4_MODIFY && l.topics.length === 3 && l.data.length >= 2 + 64 * 4) {
      const liq = int(word(l.data, 2)), lo = tick(word(l.data, 0)), hi = tick(word(l.data, 1));
      if (liq && lo != null && hi != null) out.push({ ...base, pool: t1, venue: 4, manager: l.address, owner: addr(t2), log_index: l.log_index,
        tick_lower: lo, tick_upper: hi, salt: "0x" + word(l.data, 3), liq });
    } else if ((t0 === V3_MINT || t0 === V3_BURN) && l.topics.length === 4 && l.data.length >= 2 + 64 * 3) {
      const amount = uint(word(l.data, t0 === V3_MINT ? 1 : 0)), lo = tick(t2.slice(2)), hi = tick(t3.slice(2)); // Mint's data starts with the sender
      if (amount && lo != null && hi != null) out.push({ ...base, pool: l.address, venue: 3, manager: l.address, owner: addr(t1), log_index: l.log_index,
        tick_lower: lo, tick_upper: hi, salt: "", liq: t0 === V3_MINT ? amount : -amount });
    } else if ((t0 === NPM_INC || t0 === NPM_DEC) && l.topics.length === 2) {
      const liq = uint(word(l.data, 0)) * (t0 === NPM_INC ? 1n : -1n);
      // the pool event this call made: the latest one before it, owned by this NPM, for the same liquidity
      for (let i = out.length - 1; i >= 0; i--) {
        const e = out[i];
        if (e.venue === 3 && !e.nft && e.owner === l.address && e.liq === liq) { e.nft = l.address; e.token_id = uint(t1.slice(2)).toString(); break; }
      }
    } else if ((t0 === V2_MINT && l.topics.length === 2) || (t0 === V2_BURN && l.topics.length === 3)) {
      // A v2 event carries token amounts, not liquidity: the pair's own LP-token mint (0x0 → owner) or burn (→ 0x0) just
      // before it does. The latest one: a first mint locks 1000 at 0x0 and a fee-on pair mints to feeTo before the user's.
      // Owner: who got the LP tokens (mint) or the tokens back (Burn's `to`). No ticks: a v2 position is fungible.
      const mint = t0 === V2_MINT;
      for (let j = i - 1; j >= 0; j--) {
        const x = logs[j];
        if (x.address !== l.address || x.topics[0] !== TRANSFER || x.topics.length !== 3 || x.topics[mint ? 1 : 2] !== ZERO) continue;
        const liq = uint(word(x.data, 0));
        if (liq) out.push({ ...base, pool: l.address, venue: 2, manager: l.address, owner: addr(mint ? x.topics[2] : t2), log_index: l.log_index,
          tick_lower: 0, tick_upper: 0, salt: "", liq: mint ? liq : -liq });
        break;
      }
    }
  }
  return out.map(({ liq, ...r }) => ({ ...r, liquidity: liq.toString() }));
}
