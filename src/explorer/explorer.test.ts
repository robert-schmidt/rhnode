import assert from "node:assert/strict";
import { test } from "node:test";
import { compact, cut, html, hx, JS_PATH, page, units, withHead, withToken } from "./html.ts";
import { explorer, route, seoHead } from "./index.ts";
import { failState } from "./pages.ts";

const XSS = `"><script>alert(1)</script><img src=x onerror=alert(1)>`;

test("chain and request data come out escaped", () => {
  const out = page(XSS, html`<p>${XSS}</p><a href="/x/${XSS}">${[XSS, XSS]}</a>`, { q: XSS });
  assert.ok(!out.includes("<script>alert") && !out.includes("<img src=x"));
  assert.equal(out.split("&lt;script&gt;").length - 1, 6);
});

test("units", () => {
  assert.equal(units(1234567890000000000000n, 18), "1,234.56789");
  assert.equal(units(1n, 18), "<0.000001");
  assert.equal(units("-1500000", 6), "-1.5");
  assert.equal(units(42n, 0), "42");
});

test("compact", () => {
  assert.equal(compact(46007944562000000000000000n, 18), "46.01M");
  assert.equal(compact(3091937700n, 6), "3,091.94");
  assert.equal(compact(34200000000000000n, 18), "0.0342");
  assert.equal(compact(5n, 18), "<0.0001");
  assert.equal(compact(0n, 18), "0");
});

test("names from the chain are cut, and a short hash marks its middle for phones", () => {
  assert.equal(cut("Max", 24), "Max");
  assert.equal(cut("x".repeat(34_189), 60), "x".repeat(59) + "…");
  assert.equal(cut("🐸".repeat(30), 5), "🐸🐸🐸🐸…"); // never half a character
  assert.equal(hx("0x821fd8485320e5a3849748b7b9200bf60120870c").s, '0x821f<i class="x">d848</i>…<i class="x">0120</i>870c');
  assert.equal(hx("0x1234").s, "0x1234");
});

test("every page loads the script (the search hint); the live home page keeps a no-script refresh", () => {
  const p = page("x", html``, { refresh: 10, live: true }), other = page("x", html``, { refresh: 10 });
  assert.ok(p.includes(`<script src="${JS_PATH}" defer>`) && p.includes('<noscript><meta http-equiv="refresh" content="10"></noscript>'));
  assert.ok(other.includes(`<script src="${JS_PATH}" defer>`) && !other.includes("<noscript>"));
  assert.equal((route("/live", new URLSearchParams()) as { key: string }).key, "/live");
});

test("route validates before anything is queried", () => {
  const q = new URLSearchParams();
  for (const bad of ["/block/1e9", "/block/0x12", "/tx/0xzz", `/tx/${encodeURIComponent(XSS)}`, "/address/0x123"])
    assert.equal((route(bad, q) as { key: string }).key, "/404", bad);
  assert.equal(route("/nope", q), null);
  assert.equal((route("/block/00042", q) as { key: string }).key, "/block/42");
  const A = "0x" + "Ab".repeat(20);
  assert.deepEqual(route(`/address/${A}`, q), { redirect: `/address/${A.toLowerCase()}` });
  assert.deepEqual(route(`/address/${A.toLowerCase()}`, new URLSearchParams("txb=5&evil=<x>")), { redirect: `/address/${A.toLowerCase()}?txb=5` });
  assert.equal((route(`/address/${A.toLowerCase()}`, new URLSearchParams("txb=5")) as { key: string }).key, `/address/${A.toLowerCase()}?txb=5`);
  assert.equal((route("/search", new URLSearchParams({ q: "x".repeat(500) })) as { q: string }).q.length, 100);
});

test("access tokens and codes", async () => {
  const { cfg } = await import("../config.ts");
  const g = await import("./gate.ts");
  (cfg.explorer as { secret: string }).secret = "test-secret";
  const t = g.mint("Alice-1");
  assert.equal(g.verify(t), "alice-1");
  assert.equal(g.verify(t.replace(/.$/, (c) => (c === "A" ? "B" : "A"))), null);
  assert.equal(g.verify(t.replace("alice-1", "bob")), null);
  assert.equal(g.verify(`${t}<x>`), null);
  cfg.explorer.revoked.add("alice-1");
  assert.equal(g.verify(t), null);
  cfg.explorer.revoked.delete("alice-1");
  const { code, cookie } = g.challenge();
  assert.equal(g.codeOf(cookie), code);
  assert.equal(g.codeOf(cookie.replace(code, "0".repeat(16))), null);
  (cfg.explorer as { secret: string }).secret = "other";
  assert.equal(g.verify(t), null);
});

test("push4s: dispatcher constants only (not PUSH4 bytes inside another push)", async () => {
  const { push4s } = await import("./names.ts");
  const s = push4s("0x63a9059cbb14" + "7f" + "63095ea7b3".padEnd(64, "0") + "00");
  assert.ok(s.has("0xa9059cbb"));
  assert.ok(!s.has("0x095ea7b3"));
});

test("failed txs, 5 min: elevated against the day's share, degraded over half, nothing on a thin sample", () => {
  assert.equal(failState(0.2, 10_000, 0.15)?.level, "normal");
  assert.equal(failState(0.24, 10_000, 0.15)?.level, "elevated");
  assert.equal(failState(0.3, 10_000, 0.15)?.level, "elevated");
  assert.equal(failState(0.51, 10_000, 0.4)?.level, "degraded");
  assert.equal(failState(0.9, 299, 0.15), null);
  assert.equal(failState(0.2, 10_000, 0), null);
});

test("the search hint route takes a whole lowercase address only", () => {
  const r = route("/hint/0x" + "ab".repeat(20), new URLSearchParams());
  assert.ok(r && "key" in r && r.key === "/hint/0x" + "ab".repeat(20));
  for (const p of ["/hint/0x" + "AB".repeat(20), "/hint/0x1234", "/hint/" + XSS]) assert.equal(route(p, new URLSearchParams()), null);
});

test("the footer shows the visitor's own token with a copy link, escaped, and nothing without one", () => {
  const p = page("x", html``);
  assert.ok(withToken(p, "me.1793360000.abc").includes('<span class="mono token">me.1793360000.abc</span> <a href="#" data-copy="me.1793360000.abc">copy</a>'));
  assert.ok(withToken(p, '"><b>').includes("&quot;&gt;&lt;b&gt;") && !withToken(p, '"><b>').includes('"><b>'));
  assert.ok(!withToken(p, null).includes("<!--rhx-->") && !withToken(p, null).includes("access token"));
});

test("a page comes as a shell that fills itself in; /live and /hint come as they are", async () => {
  const http = await import("node:http"), { cfg } = await import("../config.ts"), was = cfg.explorer.secret;
  (cfg.explorer as { secret: string }).secret = ""; // ungated: earlier tests set a secret
  const srv = http.createServer((req, res) => void explorer(req, res, new URL(req.url!, "http://x"), null as never)).listen(0);
  const port = (srv.address() as { port: number }).port, get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`).then((r) => r.text());
  try {
    const shell = await get("/block/5?x=1");
    assert.ok(shell.includes('<div id="fill" data-src="/block/5?x=1">') && shell.includes('content="0;url=/block/5?x=1&amp;full=1"'));
    assert.ok((await get("/")).includes('data-src="/"') && (await get("/")).includes("url=/?full=1"));
    assert.ok(!(await get("/block/nope")).includes('id="fill"')); // the 404 page, at once
  } finally { srv.close(); (cfg.explorer as { secret: string }).secret = was; }
});

test("guest passes: made with a listed API key, good for ten minutes; the guest cookie is ours and ends with the listing", async () => {
  const { cfg } = await import("../config.ts"), g = await import("./gate.ts");
  (cfg.explorer as { secret: string }).secret = "test-secret";
  cfg.api.keys.set("key-1", "partner"); cfg.api.keys.set("key-2", "other");
  cfg.explorer.passes.add("partner");
  const now = 1_800_000_000_000, p = g.pass("partner", "key-1", now);
  assert.equal(g.passOf(p, now + 599_000), "partner");
  assert.equal(g.passOf(p, now + 601_000), null); // too old
  assert.equal(g.passOf(g.pass("partner", "key-2", now), now), null); // another key
  assert.equal(g.passOf(g.pass("other", "key-2", now), now), null); // a key that is not listed
  assert.equal(g.passOf(`${p}<x>`, now), null);
  const c = g.guest("partner", now);
  assert.equal(g.guestOf(c, now + (g.GUEST_S - 1) * 1000), "partner");
  assert.equal(g.guestOf(c, now + (g.GUEST_S + 1) * 1000), null);
  assert.equal(g.guestOf(c.replace("partner", "other"), now), null);
  cfg.explorer.passes.delete("partner");
  assert.equal(g.guestOf(c, now), null);
  assert.equal(g.passOf(p, now), null);
  cfg.api.keys.delete("key-1"); cfg.api.keys.delete("key-2");
});

test("a gated explorer: the home page is open with EXPLORER_OPEN=home, a pass makes a guest, a cached page is open with =cached", async () => {
  const http = await import("node:http"), { cfg } = await import("../config.ts"), g = await import("./gate.ts"), was = cfg.explorer.secret;
  (cfg.explorer as { secret: string }).secret = "test-secret";
  cfg.api.keys.set("key-1", "partner"); cfg.explorer.passes.add("partner");
  const srv = http.createServer((req, res) => void explorer(req, res, new URL(req.url!, "http://x"), null as never)).listen(0);
  const port = (srv.address() as { port: number }).port;
  const get = (p: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}${p}`, { redirect: "manual", headers });
  try {
    assert.equal((await get("/")).headers.get("location"), "/access"); // nothing is open yet
    cfg.explorer.open.add("home");
    assert.equal((await get("/")).status, 200);
    assert.equal((await get("/block/5")).headers.get("location"), "/access");
    const bad = await get("/block/5?pass=partner.1.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    assert.ok(bad.status === 303 && bad.headers.get("location") === "/block/5" && !bad.headers.get("set-cookie"));
    const ok = await get(`/block/5?pass=${g.pass("partner", "key-1")}`), cookie = (ok.headers.get("set-cookie") ?? "").split(";")[0];
    assert.ok(ok.status === 303 && ok.headers.get("location") === "/block/5" && cookie.startsWith("rhg=partner."));
    const page = await get("/block/5", { cookie });
    assert.ok(page.status === 200 && !(await page.text()).includes("access token")); // a guest has no token to show
    // a page somebody rendered (here the 404 page, which needs no node) is open while it is cached, once =cached says so
    assert.equal((await get("/block/nope", { cookie })).status, 404);
    assert.equal((await get("/block/nope")).headers.get("location"), "/access");
    cfg.explorer.open.add("cached");
    assert.equal((await get("/block/nope")).status, 404);
    assert.equal((await get("/tx/0x" + "ab".repeat(32))).headers.get("location"), "/access"); // not rendered: still gated
    // =links opens what a wallet links to, the first page only: paging and fragments stay gated
    cfg.explorer.open.add("links");
    assert.notEqual((await get("/tx/0x" + "ab".repeat(32))).status, 303); // in (no node here: it answers 503, not /access)
    assert.equal((await get(`/address/0x${"ab".repeat(20)}?txb=5`)).headers.get("location"), "/access");
    assert.equal((await get(`/early/0x${"ab".repeat(20)}`)).headers.get("location"), "/access");
    cfg.explorer.open.delete("links");
    // EXPLORER_TRIAL: a shell only checks, the fill counts; past the allowance it is /access again; fragments never
    const n = new Map<string, number>(), { trialStore } = await import("./index.ts");
    trialStore({ get: async (k) => (n.has(k) ? String(n.get(k)) : null), incr: async (k) => { n.set(k, (n.get(k) ?? 0) + 1); return n.get(k)!; }, expire: async () => 1 });
    (cfg.explorer as { trial: number }).trial = 2;
    (cfg.explorer as { trialRate: number }).trialRate = 0;
    const tx = (i: number) => `/tx/0x${String(i).repeat(64)}`, fill = { "x-rhx-fill": "1" };
    assert.equal((await get(tx(1))).status, 200); // the shell
    assert.equal([...n.values()].join(), "");
    assert.notEqual((await get(tx(1), fill)).status, 303);
    assert.notEqual((await get(tx(2), fill)).status, 303);
    assert.equal([...n.values()].join(), "2");
    assert.equal((await get(tx(3))).headers.get("location"), "/access");
    assert.equal((await get(tx(3), fill)).headers.get("location"), "/access");
    // EXPLORER_TRIAL_RATE: every IP's renders count toward one cap a minute; past it a fresh IP is sent to /access too
    n.clear();
    (cfg.explorer as { trialRate: number }).trialRate = 2;
    for (const ip of ["10.0.0.1", "10.0.0.2"]) assert.notEqual((await get(tx(4), { ...fill, "x-real-ip": ip })).status, 303);
    assert.equal((await get(tx(4), { ...fill, "x-real-ip": "10.0.0.3" })).headers.get("location"), "/access");
    assert.equal(n.get("rh:trial:10.0.0.3"), undefined); // turned away by the cap: its own allowance is untouched
    (cfg.explorer as { trialRate: number }).trialRate = 0;
    n.clear();
    assert.equal((await get(`/early/0x${"ab".repeat(20)}`)).headers.get("location"), "/access");
    (cfg.explorer as { trial: number }).trial = 0;
    // /access names the pass site as the second free way in, only while it is set and passes are on
    assert.ok(!(await (await get("/access")).text()).includes("Two free ways in"));
    (cfg.explorer as { passSite: { text: string; url: string } | null }).passSite = { text: "partner.example", url: "https://partner.example" };
    const two = await (await get("/access")).text();
    assert.ok(two.includes("Two free ways in") && two.includes('href="https://partner.example"') && two.includes("Get a token"));
    cfg.explorer.passes.clear();
    assert.ok(!(await (await get("/access")).text()).includes("Two free ways in"));
  } finally {
    srv.close(); (cfg.explorer as { secret: string }).secret = was; (cfg.explorer as { passSite: unknown }).passSite = null;
    cfg.explorer.open.clear(); cfg.explorer.passes.clear(); cfg.api.keys.delete("key-1");
  }
});

test("EXPLORER_GA: pages load gtag.js and name the id for live.js only when it is set", async () => {
  const { cfg } = await import("../config.ts"), e = cfg.explorer as { ga: string };
  assert.ok(!page("x", html``).includes("googletagmanager"));
  e.ga = "G-TEST1234";
  try {
    const p = page("x", html``);
    assert.ok(p.includes('data-ga="G-TEST1234"') && p.includes('src="https://www.googletagmanager.com/gtag/js?id=G-TEST1234" async'));
  } finally { e.ga = ""; }
});

test("seo: every page has the head slot; it is empty without EXPLORER_URL and never takes a page's own text", () => {
  const out = page("About", html`<p>x</p>`);
  assert.equal(out.split("<!--rhh-->").length - 1, 1);
  assert.equal(seoHead("/"), ""); // EXPLORER_URL is unset in tests
  assert.ok(!withHead(out, seoHead("/about")).includes("<!--rhh-->"));
  assert.ok(withHead(out, "<link rel=\"canonical\" href=\"https://x\">").includes("canonical"));
});
