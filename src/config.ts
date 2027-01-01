// All settings, from env. Two deployment profiles (ARCHITECTURE §8.1): `lite` (no node,
// free endpoints) and `full` (own Nitro). A profile only picks defaults; every setting
// can still be overridden on its own, so behavior never forks on the profile name.
const env = process.env;
const profile = (env.PROFILE ?? "lite") as "lite" | "full";
if (profile !== "lite" && profile !== "full") throw new Error(`PROFILE must be lite|full, got ${profile}`);
/** "text|https://url" → a link, or null when unset or malformed (the explorer's credit and pass site). */
const link = (v?: string) => { const c = (v ?? "").split("|"); return c.length === 2 && /^https:\/\/[^\s"<>]+$/.test(c[1]) ? { text: c[0], url: c[1] } : null; };

const preset = {
  lite: { scope: "watched", traces: "off", ttlDays: 3 },
  full: { scope: "all", traces: "tip", ttlDays: 14 },
}[profile];

/** `url|rps,url|rps`. Measured keyless limits (research/free-chain-data.md §3): official ~15 rps, dRPC ~15,
 *  PublicNode ~25, Pocket 1,200/min shared. Defaults stay below them. All five serve eth_getBlockReceipts
 *  (checked 2026-10-29). Tenderly is left out on purpose: its keyless HTTP has a 1 GB/day egress cap
 *  (x-tdly-egress-limit) that tip ingest alone nearly uses up. It is also the only one whose eth_getLogs
 *  carries a real blockTimestamp (the official RPC returns 0x0), worth keeping for a one-off log job. */
const FREE_HTTP = [
  "https://rpc.mainnet.chain.robinhood.com|10",
  "https://robinhood.drpc.org|10",
  "https://robinhood-rpc.publicnode.com|10",
  "https://robinhood.api.pocket.network|5",
  "https://rpc.sentio.xyz/robinhood|5",
].join(",");

export type Upstream = { url: string; rps: number };
export const parseUpstreams = (s: string): Upstream[] =>
  s.split(",").map((x) => x.trim()).filter(Boolean).map((x) => {
    const [url, rps] = x.split("|");
    return { url, rps: Number(rps ?? 10) };
  });

const int = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));

export const cfg = {
  profile,
  upstreamHttp: parseUpstreams(env.UPSTREAM_HTTP ?? FREE_HTTP),
  /** Concurrent requests allowed to our own node before the API fails calls over to a public endpoint (2026-12-15: a
   *  traffic burst piled hundreds of eth_getLogs/eth_call requests onto Nitro at once — its 1000 rps budget admits a
   *  burst fine, but each call then competed for Nitro's own CPU and blew past our 10 s client timeout, which stalled
   *  /health and anything else sharing that path). ponytail: a flat guess, not measured against Nitro's real
   *  capacity; raise it if normal traffic starts failing over needlessly, lower it if Nitro still backs up. */
  nodeMaxInflight: int(env.NODE_MAX_INFLIGHT, 16),
  /** One caller's key (cfg.api.keys name) that always gets NODE_RESERVED_SLOTS of nodeMaxInflight to itself - a floor,
   *  not a ceiling: it draws from the shared rest too when that's free, nobody else ever touches its reserved slots.
   *  Empty key = off (everyone shares nodeMaxInflight, same as before this existed). */
  nodeReservedKey: env.NODE_RESERVED_KEY ?? "",
  nodeReservedSlots: int(env.NODE_RESERVED_SLOTS, 4),
  /** v4 pool lookups (one whole-range eth_getLogs per pool, ~1 KB): Tenderly is the free endpoint that allows it.
   *  ponytail: no fallback; if it fails the pool is retried an hour later. Fallback = official RPC in 10M-block windows. */
  lookupHttp: parseUpstreams(env.LOOKUP_HTTP ?? "https://robinhood-chain.gateway.tenderly.co|5"),
  ingestScope: (env.INGEST_SCOPE ?? preset.scope) as "all" | "watched",
  traces: (env.TRACES ?? preset.traces) as "off" | "tip",
  rawTtlDays: int(env.RAW_TTL_DAYS, preset.ttlDays),
  /** Blocks per insert. Batches are aligned to multiples of this, so a re-run produces the same
   *  batches and ClickHouse drops them by dedup token. Changing it breaks re-run dedup of older ranges. */
  batchBlocks: int(env.BATCH_BLOCKS, 10),
  /** First block on an empty cursor; empty = the current head. */
  startBlock: env.START_BLOCK ? Number(env.START_BLOCK) : null,
  /** LAUNCH keep bit: a new token's first N hours of activity are kept. */
  launchWindowHours: int(env.LAUNCH_WINDOW_HOURS, 24),
  /** Pub/sub between ingest (publishes each batch's blocks + logs) and the API (WebSocket fan-out). Empty = off. */
  redisUrl: env.REDIS_URL ?? "",
  api: {
    port: int(env.API_LISTEN_PORT, 8080),
    /** `name:key,name:key`. Every route except /health needs one (header x-api-key, ?apikey=, or /rpc/<key>, /ws/<key>). */
    keys: new Map((env.API_KEYS ?? "").split(",").map((x) => x.trim()).filter(Boolean).map((x) => { const i = x.indexOf(":"); return [x.slice(i + 1), x.slice(0, i)] as [string, string]; })),
    /** `name,name`: keys served first under load (ClickHouse workloads apps_*, migration 031); others run in "bulk". */
    priority: new Set((env.API_PRIORITY ?? "").split(",").map((x) => x.trim()).filter(Boolean)),
    /** Requests per second per key (token bucket, 2 s burst). WebSocket notifications don't count. */
    rps: int(env.API_RPS, 200),
    /** Immutable JSON-RPC results (receipts, txs, old blocks) kept in memory. */
    cacheMb: int(env.API_CACHE_MB, 128),
    /** eth_sendRawTransaction goes here only, once (never retried across endpoints). */
    sendHttp: parseUpstreams(env.SEND_HTTP ?? "https://rpc.mainnet.chain.robinhood.com|20"),
    /** Optional: Blockscout PRO key. When set, /api questions we can't answer exactly are proxied there. */
    blockscoutKey: env.BLOCKSCOUT_API_KEY ?? "",
  },
  /** The explorer's pages (src/explorer). With a secret they need an access token (src/explorer/gate.ts); empty = open. */
  explorer: {
    secret: env.EXPLORER_SECRET ?? "",
    /** Self-serve tokens: the GitHub repo where an access issue is opened (owner/name). */
    repo: env.EXPLORER_REPO ?? "", // default: the repo the footer links
    /** The issue's author must also have starred the repo. */
    requireStar: env.EXPLORER_REQUIRE_STAR !== "0",
    /** Optional logo beside the header title: a PNG/SVG/GIF/WebP file path in the container; none when unset. */
    logo: env.EXPLORER_LOGO ?? "",
    /** Optional favicon: a PNG/SVG/GIF/WebP file path in the container; /favicon.ico answers 204 when unset. */
    favicon: env.EXPLORER_FAVICON ?? "",
    /** Optional footer credit, "text|https://url" (e.g. who the deployment is run for); none when unset. */
    credit: link(env.EXPLORER_CREDIT),
    /** Optional second footer link, "text|https://url" (e.g. the deployment's account on X); none when unset. */
    social: link(env.EXPLORER_SOCIAL),
    /** Optional, with passes: the site whose signed-in users come in by a pass, "name|https://url", named on /access as
     *  the second free way in; none when unset. */
    passSite: link(env.EXPLORER_PASS_SITE),
    /** Buttons on token pages: `icon|text|url[|code[|note]];…` (a code: the button opens a small dialog with it and a copy link first; a note: one more sentence in it), {token} in the url is the token's address; icon `trade` or `scan` (any
     *  other: none). Only https links. */
    tokenLinks: (env.EXPLORER_TOKEN_LINKS ?? "").split(";").map((e) => e.trim().split("|"))
      .filter((c) => c.length >= 3 && c.length <= 5 && /^https:\/\/[^\s"<>]+$/.test(c[2]) && (!c[3] || /^[A-Za-z0-9_-]{2,32}$/.test(c[3])) && (c[4] ?? "").length <= 240)
      .map(([icon, text, url, code, note]) => ({ icon, text, url, code: code ?? "", note: note ?? "" })),
    /** Optional: the explorer's public origin (https://host, no path): canonical and social tags on the open pages, the sitemap and
     *  robots.txt's Sitemap line use it; none when unset (the Host header is never trusted for it). */
    url: /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(env.EXPLORER_URL ?? "") ? env.EXPLORER_URL!.toLowerCase() : "",
    /** Optional Google Analytics 4 measurement id (G-…): every page loads gtag.js and the CSP admits Google's hosts; none when unset. */
    ga: /^G-[A-Z0-9]{4,20}$/.test(env.EXPLORER_GA ?? "") ? env.EXPLORER_GA! : "",
    /** Optional: a GitHub token (no scopes) lifts the keyless 60 requests/h. Never logged. */
    githubToken: env.GITHUB_TOKEN ?? "",
    /** On a gated explorer, what needs no token: `home` (the home page, its live feed and charts, /about) and/or
     *  `cached` (any page while a rendered copy is still in the cache: sending it costs nothing) and/or `links` (the first page
     *  of /tx, /block, /address: what wallets link to, EIP-3091). Empty: all gated. */
    open: new Set((env.EXPLORER_OPEN ?? "").split(",").map((x) => x.trim()).filter(Boolean)),
    /** EXPLORER_TRIAL: gated pages each IP may view without a token (src/explorer/index.ts trial()); 0 = none. */
    trial: Math.max(0, Number(env.EXPLORER_TRIAL ?? 0) || 0),
    /** EXPLORER_TRIAL_RATE: trial renders a minute for all visitors together (a walker on fresh IPs gets `trial` pages each); 0 = no cap. */
    trialRate: Math.max(0, Number(env.EXPLORER_TRIAL_RATE ?? 120) || 0),
    /** Guest passes (src/explorer/gate.ts): names of API_KEYS whose holder may send its own visitors in without a token. */
    passes: new Set((env.EXPLORER_PASSES ?? "").split(",").map((x) => x.trim()).filter(Boolean)),
    /** GitHub logins whose tokens no longer work. */
    revoked: new Set((env.EXPLORER_REVOKED ?? "").toLowerCase().split(",").map((x) => x.trim()).filter(Boolean)),
  },
  clickhouse: {
    url: env.CLICKHOUSE_URL ?? "http://127.0.0.1:8123",
    username: env.CLICKHOUSE_USER ?? "rhnode",
    password: env.CLICKHOUSE_PASSWORD ?? "",
    database: env.CLICKHOUSE_DB ?? "rhnode",
    // query_log keeps a query's end (time, rows, CPU, error), not its start too: nobody reads the start rows, half of 11M a day, and
    // merging that log was a fifth of all the disk reads and writes of merges (120 of 577 GiB read in 24 h, 2026-12-31).
    clickhouse_settings: { log_queries_min_type: "QUERY_FINISH" as const },
  },
};
