// Access tokens for the explorer's pages (on when EXPLORER_SECRET is set). A token is `<login>.<issued>.<mac>`, the mac an
// HMAC of the first two parts under the secret, so nothing is stored: EXPLORER_REVOKED or a new secret takes tokens back.
// Self-serve: /access hands the browser a code, bound to it by a signed cookie. The visitor opens a GitHub issue containing
// the code (and stars the repo); /access/claim finds that issue and mints a token for its author. Someone who opened an
// issue before (any state) comments the code on it instead of opening another (2026-11-02): the comment proves the
// account, a typed login wouldn't. The token is shown only to the browser that holds the code's cookie, never posted on
// GitHub, so a code copied from a public issue is useless.
// By hand: `node src/explorer/gate.ts mint <login>` (with EXPLORER_SECRET in the env).
// Not everything needs a token: EXPLORER_OPEN opens the home page and cached pages (index.ts), and a site with an API key
// can bring its own visitors in as guests (passes, below).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { cfg } from "../config.ts";
import { REPO } from "./html.ts";

export const REPO_NAME = cfg.explorer.repo || REPO.replace("https://github.com/", "");
export const gated = () => cfg.explorer.secret !== "";
const mac = (s: string) => createHmac("sha256", cfg.explorer.secret).update(s).digest("base64url").slice(0, 32);
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function mint(login: string, now = Date.now()): string {
  const body = `${login.toLowerCase()}.${Math.floor(now / 1000)}`;
  return `${body}.${mac(body)}`;
}
/** The GitHub login a token was issued to, or null. */
export function verify(token: string | undefined): string | null {
  const m = (token ?? "").trim().match(/^([a-z0-9-]{1,39})\.(\d{1,12})\.([A-Za-z0-9_-]{32})$/);
  if (!m || !same(mac(`${m[1]}.${m[2]}`), m[3]) || cfg.explorer.revoked.has(m[1])) return null;
  return m[1];
}

// Guest passes (EXPLORER_PASSES=name[,name], names of API_KEYS): a site that holds one of those API keys sends its own
// visitors here with ?pass=<name>.<unix seconds>.<mac>, mac = the first 32 base64url characters of
// HMAC-SHA256(its API key, "explorer-pass:<name>.<unix seconds>"), made when the visitor clicks (it is good for PASS_S
// either side of its time). The visitor is sent on to the address without the pass, with a guest cookie for GUEST_S: no
// GitHub account, no token to keep. Nothing is stored and no new secret is shared: taking the name out of
// EXPLORER_PASSES (or changing its API key) ends its passes and its guests.
const PASS_S = 600;
export const GUEST_S = 30 * 86_400;
const PASS = /^([a-z0-9_-]{1,32})\.(\d{1,12})\.([A-Za-z0-9_-]{32})$/;
const passMac = (key: string, body: string) => createHmac("sha256", key).update(`explorer-pass:${body}`).digest("base64url").slice(0, 32);
const keyOf = (name: string) => (cfg.explorer.passes.has(name) ? [...cfg.api.keys].find(([, n]) => n === name)?.[0] : undefined);
/** What the linking site computes (here for the test and as the reference). */
export const pass = (name: string, key: string, now = Date.now()) => { const b = `${name}.${Math.floor(now / 1000)}`; return `${b}.${passMac(key, b)}`; };
/** The name a pass was made under, or null (unknown name, wrong mac, older or newer than PASS_S). */
export function passOf(p: string | null | undefined, now = Date.now()): string | null {
  const m = (p ?? "").match(PASS), key = m && keyOf(m[1]);
  return m && key && same(passMac(key, `${m[1]}.${m[2]}`), m[3]) && Math.abs(now / 1000 - Number(m[2])) <= PASS_S ? m[1] : null;
}
/** The guest cookie: `<name>.<expires>.<mac>` under our own secret. */
export const guest = (name: string, now = Date.now()) => { const b = `${name}.${Math.floor(now / 1000) + GUEST_S}`; return `${b}.${mac(`guest:${b}`)}`; };
export function guestOf(c: string | undefined, now = Date.now()): string | null {
  const m = (c ?? "").match(PASS);
  return m && cfg.explorer.passes.has(m[1]) && same(mac(`guest:${m[1]}.${m[2]}`), m[3]) && Number(m[2]) > now / 1000 ? m[1] : null;
}

export const CODE_PREFIX = "rhnode-access-";
export function challenge(): { code: string; cookie: string } {
  const code = randomBytes(8).toString("hex");
  return { code, cookie: `${code}.${mac(`code:${code}`)}` };
}
export function codeOf(cookie: string | undefined): string | null {
  const m = (cookie ?? "").match(/^([0-9a-f]{16})\.([A-Za-z0-9_-]{32})$/);
  return m && same(mac(`code:${m[1]}`), m[2]) ? m[1] : null;
}

// --- GitHub (keyless: 60 requests/h per IP; the issue list is memoized, a star check costs 1-3 requests) ---

async function gh<T>(path: string): Promise<T> {
  const r = await fetch(`https://api.github.com${path}`, {
    headers: { accept: "application/vnd.github+json", "user-agent": "rhnode-explorer",
      ...(cfg.explorer.githubToken ? { authorization: `Bearer ${cfg.explorer.githubToken}` } : {}) },
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`github ${r.status}${r.headers.get("x-ratelimit-remaining") === "0" ? " (rate limited)" : ""}`);
  return r.json() as Promise<T>;
}
function memo<T>(fn: () => Promise<T>) {
  let at = 0, p: Promise<T> | null = null;
  return (maxAgeMs: number) => {
    if (!p || Date.now() - at > maxAgeMs) { at = Date.now(); p = fn(); p.catch(() => { p = null; }); }
    return p;
  };
}
const issues = memo(() => gh<{ title: string; body: string | null; user: { login: string } }[]>(
  `/repos/${REPO_NAME}/issues?state=all&sort=created&direction=desc&per_page=100`));
const comments = memo(() => gh<{ body: string | null; user: { login: string } }[]>(
  `/repos/${REPO_NAME}/issues/comments?sort=created&direction=desc&per_page=100`));
/** Whether `login` ever opened an issue (or PR) in the repo, open or closed. */
const opened = async (login: string) =>
  (await gh<unknown[]>(`/repos/${REPO_NAME}/issues?state=all&creator=${encodeURIComponent(login)}&per_page=1`)).length > 0;
// GitHub stopped listing a repo's stargazers without a token (401, 2026-10-30): ask for the user's own stars instead,
// newest first, so a star given a minute ago is on page 1. ponytail: 3 pages; an older star past 300 newer ones is missed.
async function starred(login: string): Promise<boolean> {
  for (let page = 1; page <= 3; page++) {
    const p = await gh<{ full_name: string }[]>(`/users/${login}/starred?sort=created&direction=desc&per_page=100&page=${page}`);
    if (p.some((r) => r.full_name.toLowerCase() === REPO_NAME.toLowerCase())) return true;
    if (p.length < 100) return false;
  }
  return false;
}

/** The login whose issue carries the code, or whose comment does on an issue of theirs (and who starred the repo), or why not. */
export async function claim(code: string): Promise<{ login: string } | { error: string }> {
  // the oldest issue or comment with the code: a later copy of it (by someone else) never wins
  const has = (t: string | null) => (t ?? "").includes(CODE_PREFIX + code);
  const inIssue = async (age: number) => (await issues(age)).findLast((i) => has(`${i.title}\n${i.body ?? ""}`))?.user.login;
  const inComment = async (age: number) => (await comments(age)).findLast((c) => has(c.body))?.user.login;
  let who = (await inIssue(30_000)) ?? (await inIssue(10_000));
  if (!who) {
    who = (await inComment(30_000)) ?? (await inComment(10_000));
    if (!who) return { error: "No issue or comment with your code yet. GitHub can take a few seconds to list a new one: try again shortly." };
    if (!(await opened(who))) return { error: `Found your comment, @${who.toLowerCase()}, but no issue of yours here. Open one with your code instead.` };
  }
  const login = who.toLowerCase();
  if (cfg.explorer.revoked.has(login)) return { error: "Access for this account was withdrawn." };
  if (cfg.explorer.requireStar && !(await starred(login)))
    return { error: `Found your issue, @${login}, but not your star yet. Star the repo, then try again.` };
  return { login };
}

if (import.meta.main && process.argv[2] === "mint" && /^[A-Za-z0-9-]{1,39}$/.test(process.argv[3] ?? "")) {
  if (!gated()) throw new Error("EXPLORER_SECRET is not set");
  console.log(mint(process.argv[3]));
}
