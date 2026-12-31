// The event registry: every launch path the watcher subscribes to, in one
// place. Sources: docs/providers.md §2; every ABI below was pulled from the
// VERIFIED contract on Blockscout (2026-08-09) — indexed layouts included —
// and every topic0 was OBSERVED in live chain logs (fixtures/logs.json holds
// real samples used by the tests).
//
// ─── SELF-VERIFYING ──────────────────────────────────────────────────────────
// Each entry pins the topic0 we observed on-chain AND declares the event
// signature. At import, the computed selector must equal the pinned hash —
// a typo in either is a boot failure, not a silently deaf subscription.
import { decodeEventLog, parseAbiItem, toEventSelector, type AbiEvent } from "viem";
import {
  BAGS_FACTORY,
  BAGS_FACTORY_V0,
  BAGS_FACTORY_V2,
  BAGS_V4_HOOK,
  CLINK_CURVE,
  CLINK_V3_FACTORY,
  CLINK_V4_FACTORY,
  FLAP_PORTAL,
  HOODFUN_LAUNCHPAD,
  NOXA_FACTORY,
  PONS_V1_FACTORY,
  PONS_V2_FACTORY,
  PONS_V2_MEME_HOOK,
  QUOTE_ASSETS,
  TRADERBOOK_PAD,
  UERC20_FACTORY,
  UNIV2_FACTORY,
  UNIV3_FACTORY,
  UNIV4_POOL_MANAGER,
  V3LAUNCH_FACTORY,
  NATIVE_ETH,
  WETH,
  clinkCurveId,
  flapCurveId,
  lc,
} from "./constants.ts";

/** curve: a launchpad's bonding curve named by an event of its own (Flap's portal curves; a Pons curve's row comes from its launch). */
export type PoolKind = "v2" | "v3" | "v4" | "curve";

/** The curve a launch starts on, when its trades are priced by the curve's own events (swaplog.ts HOODFUN_TRADE, BAGS_*, CLINK_TRADE):
 *  the launch makes the curve's pools row (ingest decode.ts registryRow), token0 the token and token1 the quote. hood.fun's
 *  is an id under its launchpad, quoted in native ETH. A Bags curve is its own contract; one quoted in WETH takes and
 *  pays native ETH and wraps only the fees (realQuoteReserves = its ETH balance, no WETH, on 3 curves of both factories,
 *  2026-11-29), so its quote is native ETH. Clink's launch names the curve's id and its quote as they are. Pons v2's row comes from kept_launches (migration 022), Flap's from TokenQuoteSet. */
export const curvePool = (ev: ChainEvent): { pool: string; quote: string } | null =>
  ev.kind !== "launch" ? null
    : ev.source === "hood-fun" ? { pool: flapCurveId(ev.token), quote: NATIVE_ETH }
    : ev.source === "clink" && ev.curve ? { pool: ev.curve, quote: ev.pairToken! }
    : ev.source === "bags" && ev.curve ? { pool: ev.curve, quote: !ev.pairToken || ev.pairToken === WETH ? NATIVE_ETH : ev.pairToken }
    : null;

/** A normalized chain event — what the ingest layer consumes. */
export type ChainEvent =
  | {
      kind: "launch"; curve?: string; graduationThreshold?: string;
      source: string;
      token: string;
      deployer: string;
      /** Direct-to-DEX launchpads create the pool at launch. */
      pool?: string;
      poolId?: string;
      poolKind?: PoolKind;
      pairToken?: string;
      name?: string;
      symbol?: string;
      metadataUri?: string;
    }
  | { kind: "graduated"; source: string; token: string }
  | { kind: "feeRecipient"; source: string; token: string; recipient: string }
  | { kind: "migration"; source: string; token: string; pool?: string; poolId?: string; poolKind: PoolKind; pairToken?: string }
  | { kind: "pool"; source: string; poolKind: PoolKind; token0: string; token1: string; pool?: string; poolId?: string; hooks?: string; fee?: number; tickSpacing?: number };

export type RawLog = {
  address: string;
  topics: string[];
  data: `0x${string}`;
  blockNumber: string; // hex
  blockHash: string;
  transactionHash: string;
  logIndex: string; // hex
};

type Entry = {
  key: string;
  address: string;
  topic0: string; // pinned, observed on-chain
  abi: AbiEvent;
  /** Where the pinned hash was seen — provenance, for humans. */
  observed: string;
  normalize(args: Record<string, unknown>): ChainEvent;
};

const s = (v: unknown) => lc(String(v));

const entries: Entry[] = [
  // ── Pons v2 (dominant, curve-then-migrate to v4) ─────────────────────────
  {
    key: "ponsv2:TokenLaunched",
    address: PONS_V2_FACTORY,
    topic0: "0x8d4aad4953d0ca700d468f3753aa14432d1b35b43ec6409f051fb6aa43a89607",
    abi: parseAbiItem(
      "event TokenLaunched(address indexed token, address indexed curve, address indexed deployer, address pairToken, uint256 launchConfigId, uint256 graduationThreshold)",
    ) as AbiEvent,
    observed: "live factory logs (fixtures)",
    // curve + graduationThreshold ride along into launch_events.detail so a curve
    // progress read (raised on the curve vs threshold) needs no backfill later.
    normalize: (a) => ({ kind: "launch", source: "pons-v2", token: s(a.token), deployer: s(a.deployer), pairToken: s(a.pairToken), curve: s(a.curve), graduationThreshold: String(a.graduationThreshold) }),
  },
  {
    key: "ponsv2:PoolGraduated",
    address: PONS_V2_FACTORY,
    topic0: "0x0a44ef75df69c534f43cd6c1aa3ef8983065fe5fe79ef9e79f6494e6f258c259",
    abi: parseAbiItem("event PoolGraduated(address indexed token, uint256 positionId, uint256 tokenAmount, uint256 pairTokenAmount)") as AbiEvent,
    observed: "live factory logs 2026-08-09 (fixtures) — was computed-only in providers.md, now observed",
    // The v4 poolId arrives via the Initialize catch-all (Pons meme hook).
    normalize: (a) => ({ kind: "migration", source: "pons-v2", token: s(a.token), poolKind: "v4" }),
  },
  {
    // Who a launch's creator fees now go to (lib/fee-terms.ts): a creator
    // transfer, a "reassign fees to holders", or a community takeover. The
    // stored terms go stale and are re-read once — never polled.
    key: "ponsv2:CreatorFeeRecipientUpdated",
    address: PONS_V2_FACTORY,
    topic0: "0x308c390ed1ab5873392818e036cabdf408bc8ad042fbaead3108954ff75ba980",
    abi: parseAbiItem("event CreatorFeeRecipientUpdated(address indexed token, address indexed previousRecipient, address indexed newRecipient)") as AbiEvent,
    observed: "computed from the verified PonsV2LaunchFactory ABI, 2026-09-28",
    normalize: (a) => ({ kind: "feeRecipient", source: "pons-v2", token: s(a.token), recipient: s(a.newRecipient) }),
  },

  // ── Pons v1 + NOXA (direct-to-v3-pool, no migration event exists) ────────
  {
    key: "ponsv1:TokenLaunched",
    address: PONS_V1_FACTORY,
    topic0: "0xdb51ea9ad51ab453a65a4cb7e60c3cb378c9501bb002609f8f97778fb6c4235a",
    abi: parseAbiItem(
      "event TokenLaunched(address indexed token, address indexed deployer, address indexed dexFactory, address pairToken, address pool, uint256 dexId, uint256 launchConfigId, uint256 positionId, uint256 restrictionsEndBlock, uint256 initialBuyAmount)",
    ) as AbiEvent,
    observed: "live factory logs",
    normalize: (a) => ({
      kind: "launch",
      source: "pons-v1",
      token: s(a.token),
      deployer: s(a.deployer),
      pool: s(a.pool),
      poolKind: "v3",
      pairToken: s(a.pairToken),
    }),
  },
  {
    key: "noxa:TokenLaunched",
    address: NOXA_FACTORY,
    topic0: "0xdb51ea9ad51ab453a65a4cb7e60c3cb378c9501bb002609f8f97778fb6c4235a",
    abi: parseAbiItem(
      "event TokenLaunched(address indexed token, address indexed deployer, address indexed dexFactory, address pairToken, address pool, uint256 dexId, uint256 launchConfigId, uint256 positionId, uint256 restrictionsEndBlock, uint256 initialBuyAmount)",
    ) as AbiEvent,
    observed: "same codebase family as Pons v1; topic0 observed on NOXA factory (dormant since 2026-07-11)",
    normalize: (a) => ({
      kind: "launch",
      source: "noxa",
      token: s(a.token),
      deployer: s(a.deployer),
      pool: s(a.pool),
      poolKind: "v3",
      pairToken: s(a.pairToken),
    }),
  },

  // ── Flap (curve → v2 fork) ───────────────────────────────────────────────
  {
    key: "flap:TokenCreated",
    address: FLAP_PORTAL,
    topic0: "0x504e7f360b2e5fe33cbaaae4c593bc55305328341bf79009e43e0e3b7f699603",
    abi: parseAbiItem("event TokenCreated(uint256 ts, address creator, uint256 nonce, address token, string name, string symbol, string meta)") as AbiEvent,
    observed: "live portal logs (fixtures)",
    normalize: (a) => ({
      kind: "launch",
      source: "flap",
      token: s(a.token),
      deployer: s(a.creator),
      name: String(a.name ?? ""),
      symbol: String(a.symbol ?? ""),
      metadataUri: String(a.meta ?? ""),
    }),
  },
  // Emitted in every launch tx, after TokenCreated (5,693 of 5,693 in 14 days, 2026-11-29): the curve's pools row, token1
  // its quote (address(0): native ETH), so its trades (swaplog.ts FLAP_BUY/FLAP_SELL) have a pool to be priced in.
  {
    key: "flap:TokenQuoteSet",
    address: FLAP_PORTAL,
    topic0: "0x3ceb902d3c555c21c3415b6aa839104b18e4825b2f8324011ff979089a507a8c",
    abi: parseAbiItem("event TokenQuoteSet(address token, address quoteToken)") as AbiEvent,
    observed: "live portal logs (fixture), Sourcify-verified ABI of the impl 0x413612ff…",
    normalize: (a) => ({ kind: "pool", source: "flap", poolKind: "curve", pool: flapCurveId(s(a.token)), token0: s(a.token), token1: s(a.quoteToken) }),
  },
  {
    key: "flap:LaunchedToDEX",
    address: FLAP_PORTAL,
    topic0: "0x6e4f47630b8745b8cacbd44f42a8a33e7eea7cc08ef22fc7630f4f385784ff7d",
    abi: parseAbiItem("event LaunchedToDEX(address token, address pool, uint256 amount, uint256 eth)") as AbiEvent,
    observed: "live portal log block ~31821965 (fixture) — was computed-only in providers.md, now observed",
    normalize: (a) => ({ kind: "migration", source: "flap", token: s(a.token), pool: s(a.pool), poolKind: "v2" }),
  },

  // ── hood.fun (curve → v2, LP burned) ─────────────────────────────────────
  {
    key: "hoodfun:TokenCreated",
    address: HOODFUN_LAUNCHPAD,
    topic0: "0x91de26bc430b3a4f1d6cfb11d72f2e5ca75d7622d37b2a88a8998ec28e747a11",
    abi: parseAbiItem(
      "event TokenCreated(address indexed token, address indexed creator, string name, string symbol, string metadataURI, uint256 virtualEth, uint256 virtualTokens, uint256 curveSupply)",
    ) as AbiEvent,
    observed: "live launchpad logs (fixtures)",
    normalize: (a) => ({
      kind: "launch",
      source: "hood-fun",
      token: s(a.token),
      deployer: s(a.creator),
      name: String(a.name ?? ""),
      symbol: String(a.symbol ?? ""),
      metadataUri: String(a.metadataURI ?? ""),
    }),
  },
  {
    key: "hoodfun:Graduated",
    address: HOODFUN_LAUNCHPAD,
    topic0: "0x3a11b9c0ca38b86101cb9e6e1dd2f752c31467c6eaa353f931b801a338406de6",
    abi: parseAbiItem("event Graduated(address indexed token, uint256 raisedEth)") as AbiEvent,
    observed: "verified-ABI signature; selector self-check (no live sample in fixtures yet — rare event, platform quiet)",
    normalize: (a) => ({ kind: "graduated", source: "hood-fun", token: s(a.token) }),
  },
  {
    key: "hoodfun:Migrated",
    address: HOODFUN_LAUNCHPAD,
    topic0: "0x57aa04076c8e8e00f17b6f082eb7c65ec1aa90f07da036638ccfcb07dcae6cc8",
    abi: parseAbiItem(
      "event Migrated(address indexed token, address indexed pair, uint256 ethLiquidity, uint256 tokenLiquidity, uint256 lpBurned)",
    ) as AbiEvent,
    observed: "live launchpad log (fixture) — was computed-only in providers.md, now observed",
    normalize: (a) => ({ kind: "migration", source: "hood-fun", token: s(a.token), pool: s(a.pair), poolKind: "v2" }),
  },

  // ── Bags (curve → v4 with Bags hook; poolId known at CREATION) ───────────
  {
    key: "bags:TokenCreated",
    address: BAGS_FACTORY,
    topic0: "0x643b3b606052cbadac2f906ad0b462da99eda2a1d4f824d315d7f6edd3e4cced",
    abi: parseAbiItem(
      "event TokenCreated(address indexed token, address indexed curve, address indexed creator, address feeShare, address partner, bytes32 poolId, string name, string symbol, string metadataURI)",
    ) as AbiEvent,
    observed: "live factory logs (fixtures) — event was UNKNOWN in providers.md; resolved from impl ABI 0x7dfa0131…",
    normalize: (a) => ({
      kind: "launch",
      source: "bags",
      token: s(a.token),
      deployer: s(a.creator),
      curve: s(a.curve),
      poolId: String(a.poolId),
      poolKind: "v4",
      name: String(a.name ?? ""),
      symbol: String(a.symbol ?? ""),
      metadataUri: String(a.metadataURI ?? ""),
    }),
  },

  // Bags' earliest factory (constants.ts BAGS_FACTORY_V0): the first factory's event without the partner
  {
    key: "bags0:TokenCreated",
    address: BAGS_FACTORY_V0,
    topic0: "0xf14df69f42401aca6b8db1f415b9c18809e05ea2ef9aa7ee50a47bc6c2f9c6ff",
    abi: parseAbiItem(
      "event TokenCreated(address indexed token, address indexed curve, address indexed creator, address feeShare, bytes32 poolId, string name, string symbol, string metadataURI)",
    ) as AbiEvent,
    observed: "the factory's logs on our node, 2026-11-29 (fixture); ABI from Sourcify",
    normalize: (a) => ({
      kind: "launch",
      source: "bags",
      token: s(a.token),
      deployer: s(a.creator),
      curve: s(a.curve),
      poolId: String(a.poolId),
      poolKind: "v4",
      name: String(a.name ?? ""),
      symbol: String(a.symbol ?? ""),
      metadataUri: String(a.metadataURI ?? ""),
    }),
  },

  // Bags' second factory: a different TokenCreated (quote token, fees, threshold; no poolId to trust: the graduation pool comes
  // from the trades). Added 2026-11-11, checked on live fixtures.
  {
    key: "bags2:TokenCreated",
    address: BAGS_FACTORY_V2,
    topic0: "0x7abc18474707e0197bbf0490f17efabb6cb1080b3aad906fc0e33d533b3f30b9",
    abi: parseAbiItem(
      "event TokenCreated(address indexed token, address indexed creator, address indexed quoteToken, address curve, address feeShare, address partner, bytes32 poolId, uint256 graduationThreshold, (uint16,uint16,uint16,uint16) fees, uint16 partnerFeeBps, string name, string symbol, string metadataURI)",
    ) as AbiEvent,
    observed: "signature matched by hashing (no verified source), decoded on live logs 2026-10-31",
    normalize: (a) => ({
      kind: "launch",
      source: "bags",
      token: s(a.token),
      deployer: s(a.creator),
      curve: s(a.curve),
      pairToken: s(a.quoteToken),
      graduationThreshold: String(a.graduationThreshold),
      name: String(a.name ?? ""),
      symbol: String(a.symbol ?? ""),
      metadataUri: String(a.metadataURI ?? ""),
    }),
  },

  // ── V3LaunchFactory (2026-11-05): straight into a locked 1% v3 WETH pool, like Pons v1 ──
  {
    key: "v3launch:TokenLaunched",
    address: V3LAUNCH_FACTORY,
    topic0: "0xf260e22fc69ce7c0587f86d0a7f8d73e13a320b3da348784aca10f5b7439d522",
    abi: parseAbiItem(
      "event TokenLaunched(address indexed token, address indexed deployer, address indexed creatorFeeRecipient, uint256 configId, uint16 feeBps, address rewardAsset, address pool, uint256 positionId, int24 floorTick)",
    ) as AbiEvent,
    observed: "live factory log 2026-11-05 (SMOKE3, fixtures); ABI from the verified V3LaunchFactory",
    normalize: (a) => ({ kind: "launch", source: "v3launch", token: s(a.token), deployer: s(a.deployer), pool: s(a.pool), poolKind: "v3", pairToken: WETH }),
  },

  // ── Trader Book (TraderBookPadV2, public 2026-11-07): a curve inside the pad, then BookBonded into a locked pool. The v3
  // locker names its pool; the v4 locker's "pool" is the PoolManager, so a v4 bond leaves the pool to the trades. ──
  {
    key: "traderbook:BookOpened",
    address: TRADERBOOK_PAD,
    topic0: "0xc527dfbca117554b6203bf1e6687462f4cbfc35c8d6aac791f6a5ff9a63c0c2a",
    abi: parseAbiItem(
      "event BookOpened(uint256 indexed bookId, address indexed token, address indexed quote, address tba, address creator, uint8 venue, address hook, uint256 vEth, uint256 vToken, uint256 gradQuote, uint64 antiSnipeEndsAt, uint64 minBondAt, uint64 deadline)",
    ) as AbiEvent,
    observed: "live pad log 2026-11-07 (MAXLEV, Book 1, fixtures); ABI from the verified TraderBookPadV2",
    normalize: (a) => ({ kind: "launch", source: "traderbook", token: s(a.token), deployer: s(a.creator), pairToken: s(a.quote), curve: TRADERBOOK_PAD, graduationThreshold: String(a.gradQuote) }),
  },
  {
    key: "traderbook:BookBonded",
    address: TRADERBOOK_PAD,
    topic0: "0xc5205a294d9bf09180c5053a471fd63a1807d259a9cec7b0a15515392d258d7c",
    abi: parseAbiItem("event BookBonded(uint256 indexed bookId, address indexed token, address bonder, uint256 raise, uint256 lockId, address pool)") as AbiEvent,
    observed: "live pad log 2026-11-07 (MAXLEV bonded into v3 0x56b779be…, fixtures)",
    // ponytail: no v4 bond seen yet; when one is, check the locker really returns the PoolManager.
    normalize: (a) => s(a.pool) === UNIV4_POOL_MANAGER
      ? { kind: "migration", source: "traderbook", token: s(a.token), poolKind: "v4" }
      : { kind: "migration", source: "traderbook", token: s(a.token), pool: s(a.pool), poolKind: "v3" },
  },

  // ── Clink (2026-12-31; ABIs from Sourcify, exact matches): every curve inside ClinkCurve, a sold-out one listed on the v2
  // factory by anyone's migrate(). A curve launch names its curve (constants.ts clinkCurveId); the v4 and v3 factories' coins
  // open in a pool, so theirs name none and their market comes from their trades. ──
  {
    key: "clink:CurveLaunched",
    address: CLINK_CURVE,
    topic0: "0x23a4b817b3d6ac09e3153ac755ac2bf9a31b06cc8e4330975e4ffd7e356fa1b2",
    abi: parseAbiItem(
      "event CurveLaunched(address indexed token, address indexed creator, address indexed quoteToken, uint256 configId, uint256 target, uint256 virtualQuote, address pair, address creatorFeeRecipient, string name, string symbol, string metadataURI)",
    ) as AbiEvent,
    observed: "live log 2026-12-31 (TESTV2, the first launch, fixtures)",
    normalize: (a) => ({ kind: "launch", source: "clink", token: s(a.token), deployer: s(a.creator), pairToken: s(a.quoteToken), curve: clinkCurveId(s(a.token)),
      graduationThreshold: String(a.target), name: String(a.name ?? ""), symbol: String(a.symbol ?? ""), metadataUri: String(a.metadataURI ?? "") }),
  },
  {
    key: "clink:CurveClosed",
    address: CLINK_CURVE,
    topic0: "0x7af3bd9259c7bc9a2357d79512d0010fa7c7db320399e52280e157a6d725b624",
    abi: parseAbiItem("event CurveClosed(address indexed token, uint256 raised)") as AbiEvent,
    observed: "verified ABI; no live sample yet (2026-12-31)",
    normalize: (a) => ({ kind: "graduated", source: "clink", token: s(a.token) }),
  },
  {
    key: "clink:CurveListed",
    address: CLINK_CURVE,
    topic0: "0x60270c0c1adf3d9172273d4d61f897bfda68781a618a4d12e8f0b41811fcd0d0",
    abi: parseAbiItem(
      "event CurveListed(address indexed token, address indexed pair, address indexed caller, uint256 quoteAmount, uint256 tokenAmount, uint256 tokensBurned, uint256 liquidityBurned, uint256 callerPaid, uint256 protocolPaid)",
    ) as AbiEvent,
    observed: "verified ABI; no live sample yet (2026-12-31)",
    normalize: (a) => ({ kind: "migration", source: "clink", token: s(a.token), pool: s(a.pair), poolKind: "v2" }),
  },
  {
    key: "clinkv4:TokenLaunched",
    address: CLINK_V4_FACTORY,
    topic0: "0x550c1f2ecca3484dcc766f320906f4158068b7460d4a7dd91a02efe7b115c0dc",
    abi: parseAbiItem(
      "event TokenLaunched(address indexed token, address indexed creator, address indexed quoteToken, bytes32 poolId, uint256 positionId, uint256 configId, int24 openingTick, uint256 supply, string name, string symbol, string metadataURI)",
    ) as AbiEvent,
    observed: "live factory log 2026-12-31 (fixtures)",
    normalize: (a) => ({ kind: "launch", source: "clink", token: s(a.token), deployer: s(a.creator), poolId: String(a.poolId), poolKind: "v4", pairToken: s(a.quoteToken),
      name: String(a.name ?? ""), symbol: String(a.symbol ?? ""), metadataUri: String(a.metadataURI ?? "") }),
  },
  {
    key: "clinkv3:TokenLaunched",
    address: CLINK_V3_FACTORY,
    topic0: "0x550c1f2ecca3484dcc766f320906f4158068b7460d4a7dd91a02efe7b115c0dc",
    abi: parseAbiItem(
      "event TokenLaunched(address indexed token, address indexed creator, address indexed quoteToken, bytes32 poolId, uint256 positionId, uint256 configId, int24 openingTick, uint256 supply, string name, string symbol, string metadataURI)",
    ) as AbiEvent,
    observed: "live factory log 2026-12-31 (fixtures)",
    normalize: (a) => ({ kind: "launch", source: "clink", token: s(a.token), deployer: s(a.creator), pool: "0x" + s(a.poolId).slice(26), poolKind: "v3", pairToken: s(a.quoteToken),
      name: String(a.name ?? ""), symbol: String(a.symbol ?? ""), metadataUri: String(a.metadataURI ?? "") }),
  },

  // ── pools.trade (Uniswap's UERC20Factory — "built by Uniswap for RH Chain") ──
  // TokenCreated carries no deployer (unlike Pons/Bags); the token's v4 pool is
  // caught by the univ4:Initialize catch-all below (same tx), which graduates it
  // to 'pool' without touching the 'pools-trade' source set here.
  {
    key: "uerc20:TokenCreated",
    address: UERC20_FACTORY,
    topic0: "0x4ef8284ecf42d4cd19686572ffd87f630858c82398911e776cb831de35eddbf4",
    abi: parseAbiItem(
      "event TokenCreated(address tokenAddress, (string description, string website, string image, bytes extraData) metadata)",
    ) as AbiEvent,
    observed: "live UERC20Factory logs 2026-08-10 (frong + swappy creation txs); topic0 self-verified",
    normalize: (a) => ({ kind: "launch", source: "pools-trade", token: s(a.tokenAddress), deployer: "" }),
  },

  // ── Uniswap factories: the catch-all no launch path can dodge ────────────
  {
    key: "univ2:PairCreated",
    address: UNIV2_FACTORY,
    topic0: "0x0d3648bd0f6ba80134a33ba9275ac585d9d315f0ad8355cddefde31afa28d0e9",
    abi: parseAbiItem("event PairCreated(address indexed token0, address indexed token1, address pair, uint256 n)") as AbiEvent,
    observed: "canonical + live factory logs",
    normalize: (a) => ({ kind: "pool", source: "uniswap-v2", poolKind: "v2", token0: s(a.token0), token1: s(a.token1), pool: s(a.pair) }),
  },
  {
    key: "univ3:PoolCreated",
    address: UNIV3_FACTORY,
    topic0: "0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118",
    abi: parseAbiItem(
      "event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)",
    ) as AbiEvent,
    observed: "canonical + live factory logs",
    normalize: (a) => ({ kind: "pool", source: "uniswap-v3", poolKind: "v3", token0: s(a.token0), token1: s(a.token1), pool: s(a.pool) }),
  },
  {
    key: "univ4:Initialize",
    address: UNIV4_POOL_MANAGER,
    topic0: "0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438",
    abi: parseAbiItem(
      "event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)",
    ) as AbiEvent,
    observed: "live PoolManager logs (1,651 in ~5.6h measured 2026-08-09)",
    normalize: (a) => ({
      kind: "pool",
      source: "uniswap-v4",
      poolKind: "v4",
      token0: s(a.currency0),
      token1: s(a.currency1),
      poolId: String(a.id),
      hooks: s(a.hooks),
      // The rest of the PoolKey: with these on record a v4 pool can be quoted
      // later without re-reading its Initialize.
      fee: Number(a.fee),
      tickSpacing: Number(a.tickSpacing),
    }),
  },
];

// ─── The self-check: a typo'd signature or hash refuses to boot ─────────────
for (const e of entries) {
  const computed = toEventSelector(e.abi);
  if (computed !== e.topic0) {
    throw new Error(`registry ${e.key}: computed selector ${computed} does not match pinned observed topic0 ${e.topic0}`);
  }
}

const byKey = new Map(entries.map((e) => [`${e.address}:${e.topic0}`, e]));

export const registryEntries = entries;
export const watchAddresses = [...new Set(entries.map((e) => e.address))];
export const watchTopics = [...new Set(entries.map((e) => e.topic0))];

/** v4 hooks → the launchpad whose graduation pool they mark. */
export const HOOK_SOURCES: Record<string, string> = {
  [PONS_V2_MEME_HOOK]: "pons-v2",
  [BAGS_V4_HOOK]: "bags",
};

/** Which side of a pool is "the token"? The non-quote side; null when the
 *  pool is not against a known quote asset (we do not invent memecoins). */
export function tokenSideOf(token0: string, token1: string): { token: string; quote: string } | null {
  const t0 = lc(token0);
  const t1 = lc(token1);
  const q0 = QUOTE_ASSETS.includes(t0);
  const q1 = QUOTE_ASSETS.includes(t1);
  // Both sides are quote assets (WETH/USDG, native-ETH/USDG) — not a memecoin
  // pool; inventing a "token" here is how WETH/USDG leaked in as a launch.
  if (q0 && q1) return null;
  if (q1) return { token: t0, quote: t1 };
  if (q0) return { token: t1, quote: t0 };
  return null;
}

export type Decoded = { entry: Entry; event: ChainEvent; log: RawLog };

/**
 * Decode a raw log through the registry. Returns null for logs the registry
 * does not claim — the caller counts them; an unknown log is never a crash.
 */
export function decodeChainLog(log: RawLog): Decoded | null {
  const entry = byKey.get(`${lc(log.address)}:${log.topics[0]}`);
  if (!entry) return null;
  const { args } = decodeEventLog({
    abi: [entry.abi],
    data: log.data,
    topics: log.topics as [`0x${string}`, ...`0x${string}`[]],
  });
  return { entry, event: entry.normalize(args as Record<string, unknown>), log };
}
