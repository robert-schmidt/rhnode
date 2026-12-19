// The explorer: server-rendered pages (the home page's live feed is the one script, live.js), mounted by the API before its key check (pages are public).
// Requests are validated by route() before anything is queried; rendered pages are cached in memory (a page of a final
// block or tx for a day, live pages for seconds) and concurrent misses for one page share one render. Each client IP
// gets a token bucket for cache misses only, so a cached page costs nothing; nginx limits raw request rates in front.
import type http from "node:http";
import { CSS, CSS_PATH, FAVICON, html, JS, JS_PATH, LOGO, page, REPO, site, withHead, withToken, type Html } from "./html.ts";
import { challenge, claim, CODE_PREFIX, codeOf, gated, guest, GUEST_S, guestOf, mint, passOf, REPO_NAME, verify } from "./gate.ts";
import { cfg } from "../config.ts";
import { connect } from "../bus.ts";
import { about, address, block, early, hint, home, l1State, live, notFound, search, tx, type Page, type Rpc } from "./pages.ts";
import { chainCharts, RANGES, type Range } from "./charts.ts";

const SECURITY = {
  // with EXPLORER_GA, Google Analytics' hosts too (gtag.js, and where it sends hits); live.js starts it, no inline script
  "content-security-policy": ((g) => `default-src 'none'; style-src 'self'; script-src 'self'${g ? " https://www.googletagmanager.com" : ""}; connect-src 'self'${g ? " https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com" : ""}; img-src 'self' data:${g ? " https://*.google-analytics.com https://*.googletagmanager.com" : ""}; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`)(cfg.explorer.ga),
  "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
  "strict-transport-security": "max-age=31536000", // the pages are https-only (browsers ignore it over plain http)
};
const HASH = /^0x[0-9a-fA-F]{64}$/, ADDR = /^0x[0-9a-fA-F]{40}$/, NUM = /^\d{1,12}$/;

type Route = { key: string; ttl: number; q?: string; run: (rpc: Rpc) => Promise<Page> } | { redirect: string } | null;

/** PURE: the page a path asks for, with a cache key made only of validated parts; null = not ours. */
export function route(path: string, qs: URLSearchParams): Route {
  if (path === "/") {
    const range = (Object.hasOwn(RANGES, qs.get("range") ?? "") ? qs.get("range") : "7d") as Range; // anything else: the default
    return { key: `/?range=${range}`, ttl: 2, run: (rpc) => home(rpc, range) };
  }
  if (path === "/live") return { key: "/live", ttl: 1, run: (rpc) => live(rpc) };
  if (path === "/charts") { // the "Chain over time" section alone, for live.js's range switch
    const range = (Object.hasOwn(RANGES, qs.get("range") ?? "") ? qs.get("range") : "7d") as Range;
    return { key: `/charts?range=${range}`, ttl: 60, run: async () => ({ status: 200, title: "", fragment: true, body: await chainCharts(range) }) };
  }
  let m = path.match(/^\/block\/([^/]+)$/);
  if (m) {
    if (NUM.test(m[1])) return { key: `/block/${Number(m[1])}`, ttl: 5, run: (rpc) => block(rpc, String(Number(m![1]))) };
    if (HASH.test(m[1])) return { key: `/block/${m[1].toLowerCase()}`, ttl: 5, run: (rpc) => block(rpc, m![1].toLowerCase()) };
    return { key: "/404", ttl: 3600, run: async () => notFound("Not a block number or hash.") };
  }
  if ((m = path.match(/^\/tx\/([^/]+)$/))) {
    if (!HASH.test(m[1])) return { key: "/404", ttl: 3600, run: async () => notFound("Not a transaction hash.") };
    const h = m[1].toLowerCase();
    return { key: `/tx/${h}`, ttl: 5, run: (rpc) => tx(rpc, h) };
  }
  if ((m = path.match(/^\/(?:address|token)\/([^/]+)$/))) {
    if (!ADDR.test(m[1])) return { key: "/404", ttl: 3600, run: async () => notFound("Not an address.") };
    const a = m[1].toLowerCase(), p = new URLSearchParams();
    for (const k of ["txb", "tfb"]) if (NUM.test(qs.get(k) ?? "")) p.set(k, String(Number(qs.get(k))));
    const canon = `/address/${a}${p.size ? `?${p}` : ""}`;
    if (path !== `/address/${a}` || (qs.size && `?${qs}` !== (p.size ? `?${p}` : ""))) return { redirect: canon };
    return { key: canon, ttl: 10, run: (rpc) => address(rpc, a, p) };
  }
  m = path.match(/^\/hint\/(0x[0-9a-f]{40})$/);
  if (m) return { key: path, ttl: 60, run: (rpc) => hint(rpc, m![1]) };
  m = path.match(/^\/early\/(0x[0-9a-f]{40})$/); // a token page's early buyers, for live.js (data-frag)
  if (m) return { key: path, ttl: 60, run: (rpc) => early(rpc, m![1]) };
  if (path === "/about") return { key: "/about", ttl: 15, run: () => about() };
  if (path === "/search") {
    const q = (qs.get("q") ?? "").trim().slice(0, 100);
    return { key: `/search?q=${q}`, ttl: 60, q, run: (rpc) => search(rpc, q) };
  }
  return null;
}

type Out = { status: number; body: string; redirect?: string; ttl: number };
const cache = new Map<string, { out: Out; until: number }>(); // insertion order = LRU order (a hit re-inserts)
const inflight = new Map<string, Promise<Out>>();
const MAX_PAGES = 5000, IMMUTABLE_S = 86400;
const buckets = new Map<string, { tokens: number; at: number }>();
const RATE = 3, BURST = 30; // cache misses per IP per second, and the burst
/** EXPLORER_OPEN=home: these keys need no token. Their cost does not grow with the visitors: the feed is rendered at most
 *  once a second, the network numbers every 15 s, the charts every 5 minutes, whoever asks. */
const HOME = /^\/(\?range=|live$|charts\?|about$)/;
/** EXPLORER_OPEN=links (2026-12-03): what a wallet's explorer link opens (EIP-3091: /tx, /block, /address; /token redirects to
 *  /address), the first page only. Paging and fragments (early buyers, hints) stay gated: they leave the page without them. */
const LINKS = /^\/(tx|block|address)\/[^?]+$/;
// The open pages' own titles and descriptions (the shell used to say "Loading"; every page shared one description), and the
// canonical/social tags built from EXPLORER_URL (the same address for ?range= variants).
const SEO: Record<string, [string, string]> = {
  "/": ["Latest blocks and transactions", "Live blocks, transactions and charts for Robinhood Chain (4663), read from our own node and indexer."],
  "/about": ["About", "What this independent Robinhood Chain (4663) explorer reads, how fresh it is, and which pages are open."],
};
export function seoHead(path: string): string {
  const e = SEO[path];
  if (!cfg.explorer.url || !e) return "";
  const u = cfg.explorer.url + path;
  return html`<meta name="description" content="${e[1]}"><link rel="canonical" href="${u}"><meta property="og:type" content="website"><meta property="og:site_name" content="Robinhood Chain Explorer"><meta property="og:title" content="${e[0]} · Robinhood Chain Explorer"><meta property="og:description" content="${e[1]}"><meta property="og:url" content="${u}"><meta name="twitter:card" content="summary">`.s;
}
/** Served as they are (no shell): what live.js fetches into a page. */
const FRAGMENT = /^\/(live$|hint\/|charts\?|early\/)/;
// the footer's line about our own L1 node follows l1proxy's state
const l1 = () => void l1State().then((s) => { site.l1 = !!(s?.geth?.on || s?.beacon?.on); }, () => {});
l1(); setInterval(l1, 60_000).unref();

/** EXPLORER_TRIAL=n (2026-12-03): each IP may view n gated pages without a token, counted in Redis for TRIAL_S from its
 *  first. A view is the render (live.js's fill, or ?full=1); the shell before it only checks. Fragments (early buyers, hints)
 *  are not in the trial: a page leaves them out. ponytail: per IP, so a shared IP shares one allowance. No Redis: no trial. */
const TRIAL_S = 30 * 86400;
type TrialStore = { get(k: string): Promise<string | null>; incr(k: string): Promise<number>; expire(k: string, s: number): Promise<unknown> };
let trialBus: Promise<TrialStore | null> | undefined;
/** Tests: a stand-in for Redis. */
export const trialStore = (s: TrialStore) => { trialBus = Promise.resolve(s); };
async function trial(ip: string, take: boolean): Promise<boolean> {
  if (!cfg.explorer.trial || !ip) return false;
  try {
    const r = await (trialBus ??= connect());
    if (!r) return false;
    const k = `rh:trial:${ip}`;
    if (!take) return Number((await r.get(k)) ?? 0) < cfg.explorer.trial;
    // all visitors together: a walker on a fresh IP a page (2026-12-19, ~1,200 IPs a minute) would get `trial` renders from each
    if (cfg.explorer.trialRate) {
      const m = `rh:trialrate:${Math.floor(Date.now() / 60_000)}`, all = await r.incr(m);
      if (all === 1) await r.expire(m, 120);
      if (all > cfg.explorer.trialRate) return false;
    }
    const used = await r.incr(k);
    if (used === 1) await r.expire(k, TRIAL_S);
    return used <= cfg.explorer.trial;
  } catch { trialBus = undefined; return false; }
}

function allow(ip: string): boolean {
  const now = Date.now(), b = buckets.get(ip) ?? { tokens: BURST, at: now };
  b.tokens = Math.min(BURST, b.tokens + ((now - b.at) / 1000) * RATE);
  b.at = now;
  buckets.delete(ip); buckets.set(ip, b);
  if (buckets.size > 50_000) buckets.delete(buckets.keys().next().value!);
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

async function render(r: Exclude<Route, null | { redirect: string }>, rpc: Rpc): Promise<Out> {
  try {
    const p = await r.run(rpc);
    if (p.redirect) return { status: 302, body: "", redirect: p.redirect, ttl: r.ttl };
    return { status: p.status, body: p.fragment ? p.body.s : page(p.title, p.body, { q: r.q, refresh: p.refresh, live: p.live }), ttl: p.immutable ? IMMUTABLE_S : p.status === 200 ? r.ttl : 30 };
  } catch (e) { // logged, never shown (it can carry SQL or an upstream URL)
    console.warn(`[explorer] ${r.key}: ${(e as Error).message}`);
    return { status: 503, body: page("Unavailable", html`<h1>Temporarily unavailable</h1><p>The node or the index did not answer. Try again in a moment.</p>`), ttl: 0 };
  }
}

/** Serves the request and returns true when the path is an explorer page; false leaves it to the API. */
export async function explorer(req: http.IncomingMessage, res: http.ServerResponse, url: URL, rpc: Rpc): Promise<boolean> {
  if (url.pathname === CSS_PATH || url.pathname === "/static/style.css") {
    res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": url.pathname === CSS_PATH ? "public, max-age=31536000, immutable" : "no-cache", ...SECURITY });
    res.end(CSS); return true;
  }
  if (url.pathname === JS_PATH) {
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=31536000, immutable", ...SECURITY });
    res.end(JS); return true;
  }
  for (const a of [LOGO, FAVICON]) if (a && url.pathname === a.path) {
    res.writeHead(200, { "content-type": a.type, "cache-control": "public, max-age=31536000, immutable", ...SECURITY });
    res.end(a.body); return true;
  }
  if (url.pathname === "/robots.txt") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("User-agent: *\nDisallow: /search\nDisallow: /live\nDisallow: /address/\nDisallow: /tx/\nDisallow: /block/\nDisallow: /token/\nCrawl-delay: 2\n" + (cfg.explorer.url ? `Sitemap: ${cfg.explorer.url}/sitemap.xml\n` : "")); return true;
  }
  if (url.pathname === "/sitemap.xml" && cfg.explorer.url) { // the open pages only; block/tx/address/token pages are gated and disallowed
    res.writeHead(200, { "content-type": "application/xml; charset=utf-8", "cache-control": "public, max-age=3600", ...SECURITY });
    res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${Object.keys(SEO).map((p) => `<url><loc>${cfg.explorer.url}${p}</loc></url>`).join("")}</urlset>\n`); return true;
  }
  if (url.pathname === "/favicon.ico") {
    if (!FAVICON) { res.writeHead(204); res.end(); return true; }
    res.writeHead(200, { "content-type": FAVICON.type, "cache-control": "public, max-age=86400", ...SECURITY });
    res.end(FAVICON.body); return true;
  }
  if (/^\/access(\/claim|\/token)?$/.test(url.pathname)) { await access(req, res, url); return true; }
  const full = url.searchParams.has("full"); // without JavaScript: the whole page at once (the shell's <noscript> sends here)
  url.searchParams.delete("full");
  const pass = url.searchParams.get("pass"); // a guest pass from a site that links here for its visitors (gate.ts)
  url.searchParams.delete("pass");
  const r = route(url.pathname, url.searchParams);
  if (!r) return false;
  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405, { allow: "GET, HEAD" }); res.end(); return true; }
  if (pass !== null) { // good or not, on to the address without it: a pass never stays in the address bar or in a cache key
    const name = gated() ? passOf(pass) : null;
    res.writeHead(303, { location: url.pathname + url.search, "cache-control": "no-store", ...(name ? { "set-cookie": cookie("rhg", guest(name), GUEST_S) } : {}), ...SECURITY });
    res.end(); return true;
  }
  if ("redirect" in r) { res.writeHead(301, { location: r.redirect, ...SECURITY }); res.end(); return true; }
  const c = gated() ? cookies(req) : {}, token = verify(c.rhx) ? c.rhx : null; // the visitor's own token, for the footer
  const hit = ((h) => (h && h.until > Date.now() ? h : undefined))(cache.get(r.key));
  const pub = !gated() || (cfg.explorer.open.has("home") && HOME.test(r.key)) || (cfg.explorer.open.has("links") && LINKS.test(r.key));
  // In without a token: an open page, a guest, or (EXPLORER_OPEN=cached) a page whose rendered copy is still cached.
  const shell = !hit && !full && req.headers["x-rhx-fill"] !== "1" && r.key !== "/404" && !FRAGMENT.test(r.key);
  if (!pub && !token && !guestOf(c.rhg) && !(cfg.explorer.open.has("cached") && hit)
    && (FRAGMENT.test(r.key) || !(await trial(ipOf(req), !shell)))) {
    res.writeHead(303, { location: "/access", "cache-control": "no-store", ...SECURITY }); res.end(); return true;
  }
  // Pages render first and fill in after: the shell goes out at once, live.js asks the same URL again with x-rhx-fill and
  // swaps its <main> in. Fragments, error pages and a page that is already cached are served as they are.
  if (shell) {
    const src = url.pathname + url.search, nojs = `${src}${url.search ? "&" : "?"}full=1`;
    send(res, 200, SEO[url.pathname]?.[0] ?? "Loading", html`${SEO[url.pathname] ? html`<h1>${SEO[url.pathname][0]}</h1><p class="muted">${SEO[url.pathname][1]}</p>` : ""}<div id="fill" data-src="${src}"><p class="muted">Loading…</p></div>
<noscript><meta http-equiv="refresh" content="0;url=${nojs}"><p><a href="${nojs}">Open this page</a> (without JavaScript it loads in one go).</p></noscript>`,
      [], token, seoHead(url.pathname));
    return true;
  }

  let out: Out | undefined;
  if (hit) { cache.delete(r.key); cache.set(r.key, hit); out = hit.out; }
  else {
    let p = inflight.get(r.key);
    if (!p) {
      if (!allow(ipOf(req))) {
        res.writeHead(429, { "content-type": "text/plain", "retry-after": "2", ...SECURITY }); res.end("Too many requests: slow down a little.\n"); return true;
      }
      p = render(r, rpc).finally(() => inflight.delete(r.key));
      inflight.set(r.key, p);
    }
    out = await p;
    if (out.ttl > 0) {
      cache.delete(r.key); cache.set(r.key, { out, until: Date.now() + out.ttl * 1000 });
      if (cache.size > MAX_PAGES) cache.delete(cache.keys().next().value!);
    }
  }
  if (out.redirect) { res.writeHead(302, { location: out.redirect, "cache-control": "no-store", ...SECURITY }); res.end(); return true; }
  const body = withHead(withToken(out.body, token), seoHead(url.pathname));
  res.writeHead(out.status, {
    "content-type": "text/html; charset=utf-8", "content-length": Buffer.byteLength(body), vary: "x-rhx-fill",
    "cache-control": `${pub && !token ? "public" : "private"}, ${out.ttl >= IMMUTABLE_S ? "max-age=86400, immutable" : `max-age=${Math.min(out.ttl, 60)}`}`, ...SECURITY,
  });
  res.end(req.method === "HEAD" ? undefined : body);
  return true;
}

// --- access (gate.ts): the code/token page and its two forms ---

const ipOf = (req: http.IncomingMessage) => String(req.headers["x-real-ip"] ?? req.socket.remoteAddress ?? "");
const cookies = (req: http.IncomingMessage) => Object.fromEntries((req.headers.cookie ?? "").split(";")
  .map((c) => { const i = c.indexOf("="); return [c.slice(0, i).trim(), c.slice(i + 1).trim()]; }));
const cookie = (name: string, v: string, maxAge: number) => `${name}=${v}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
const YEAR = 31_536_000;

function send(res: http.ServerResponse, status: number, title: string, body: Html, setCookies: string[] = [], token: string | null = null, head = "") {
  const s = withHead(withToken(page(title, body), token), head);
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...(setCookies.length ? { "set-cookie": setCookies } : {}), ...SECURITY });
  res.end(s);
}
async function form(req: http.IncomingMessage): Promise<URLSearchParams> {
  let s = "";
  for await (const chunk of req) { s += chunk; if (s.length > 2048) throw new Error("form too large"); }
  return new URLSearchParams(s);
}

function accessPage(code: string, o: { error?: string; token?: string; login?: string | null } = {}): Html {
  const site = cfg.explorer.passes.size ? cfg.explorer.passSite : null; // the second way in exists only while passes do
  const issue = `${REPO}/issues/new?title=${encodeURIComponent("Explorer access")}&body=${encodeURIComponent(`${CODE_PREFIX}${code}\n\nWhat will you use the explorer for? (optional)`)}`;
  return html`<h1>Explorer access</h1>
${o.error ? html`<p class="bad">${o.error}</p>` : ""}
${o.token ? html`<div class="note"><p class="ok">Welcome, @${o.login}: this browser has access now.</p>
<p>Your token, for other browsers and devices. Keep it private: it is tied to your GitHub account.</p>
<p><span class="mono wrap token">${o.token}</span> <a href="#" data-copy="${o.token}">copy</a></p><p><a href="/">Open the explorer →</a></p></div>`
    : o.login ? html`<p class="ok">This browser has access (@${o.login}). <a href="/">Open the explorer →</a></p>` : ""}
<p>The explorer is free: Robinhood Chain read straight from our own node and index. Access tokens keep it fast for everyone.${cfg.explorer.open.has("home") ? html` The <a href="/">home page</a> with its live feed and charts, and <a href="/about">what runs it</a>, are open without one.` : ""}${cfg.explorer.trial ? html` Every visitor can open ${String(cfg.explorer.trial)} pages without a token, to try it.` : ""}</p>
${o.login || o.token ? "" : html`<p class="muted small">Why sign in? It costs nothing but two clicks${cfg.explorer.requireStar ? " (a star and an issue)" : ""}. ${cfg.explorer.requireStar ? "Stars help this open-source project get noticed, and keeping" : "Keeping"} the explorer behind a light gate rather than fully public keeps it fast for everyone who uses it.</p>`}
${site ? html`<h2>Two free ways in</h2>
<ol class="steps">
<li>A token of your own: the GitHub steps below${cfg.explorer.requireStar ? " (a star and an issue)" : " (an issue)"}.</li>
<li>An account on <a href="${site.url}" rel="noopener" target="_blank">${site.text}</a>: open any explorer link from there, and this browser is let in for 30 days, no token needed.</li>
</ol>` : ""}
<h2>Get a token</h2>
<ol class="steps">
${cfg.explorer.requireStar ? html`<li>Star the repository <a href="${REPO}" rel="noopener" target="_blank">${REPO_NAME}</a>.</li>` : ""}
<li>Open an issue there containing your code <span class="tag">${CODE_PREFIX}${code}</span>: <a href="${issue}" rel="noopener" target="_blank">open it prefilled</a>.
Opened one before (open or closed)? Just comment the code on it instead.</li>
<li>Come back and <form method="post" action="/access/claim" class="inline"><button>get my token</button></form></li>
</ol>
<p class="muted small">The code works only in this browser, for a day. Your token is shown here and never posted on GitHub.</p>
<h2>Have a token?</h2>
<form method="post" action="/access/token" class="row"><input name="token" required maxlength="120" autocomplete="off" spellcheck="false" placeholder="yourlogin.1793360000.…" aria-label="Access token"><button>Use it</button></form>`;
}

async function access(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
  if (!gated()) return send(res, 200, "Access", html`<h1>Explorer access</h1><p>This explorer is open: no token needed. <a href="/">Open it →</a></p>`);
  const c = cookies(req), set: string[] = [];
  let code = codeOf(c.rhc);
  const fresh = !code;
  if (!code) { const ch = challenge(); code = ch.code; set.push(cookie("rhc", ch.cookie, 86400)); }
  if (req.method === "GET" || req.method === "HEAD") return send(res, 200, "Access", accessPage(code, { login: verify(c.rhx) }), set, verify(c.rhx) ? c.rhx : null);
  if (req.method !== "POST" || url.pathname === "/access") { res.writeHead(405, { allow: "GET, POST" }); res.end(); return; }
  if (!allow(ipOf(req))) { res.writeHead(429, { "content-type": "text/plain", "retry-after": "2", ...SECURITY }); res.end("Too many requests: slow down a little.\n"); return; }
  let f: URLSearchParams;
  try { f = await form(req); } catch { res.writeHead(413); res.end(); return; }
  if (url.pathname === "/access/token") {
    const t = (f.get("token") ?? "").trim();
    if (!verify(t)) return send(res, 401, "Access", accessPage(code, { error: "That token is not valid (or was withdrawn)." }), set);
    res.writeHead(303, { location: "/", "set-cookie": [...set, cookie("rhx", t, YEAR)], "cache-control": "no-store", ...SECURITY });
    res.end(); return;
  }
  if (fresh) return send(res, 400, "Access", accessPage(code, { error: "This browser had no code yet (cookies off, or it expired). Here is a new one: put it in your issue." }), set);
  let r: Awaited<ReturnType<typeof claim>>;
  try { r = await claim(code); } catch (e) {
    console.warn(`[explorer] access claim: ${(e as Error).message}`);
    r = { error: "GitHub didn't answer just now. Try again in a few minutes." };
  }
  if ("error" in r) return send(res, 200, "Access", accessPage(code, { error: r.error }), set);
  const token = mint(r.login);
  console.log(`[explorer] access token minted for @${r.login}`);
  send(res, 200, "Access", accessPage(code, { token, login: r.login }), [cookie("rhx", token, YEAR), cookie("rhc", "", 0)]);
}
