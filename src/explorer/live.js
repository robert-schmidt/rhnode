// The home page's live feed: polls /live every 5 s (server-rendered rows, cached 1 s for everyone) and feeds rows newer than the
// ones it shows (data-o: block, or block and tx index) in at the top, spread over the poll interval so the list moves like the chain does. Pointing at a list (or focusing
// into it) pauses it; a hidden tab or an idle visitor doesn't poll, and coming back shows the current rows at once. Without this script, pages load in one go (?full=1, from the shell's <noscript>).
"use strict";
// Google Analytics, when the deployment names a measurement id (EXPLORER_GA: <html data-ga>, gtag.js loaded by the page).
(() => {
  const id = document.documentElement.dataset.ga;
  if (!id) return;
  window.dataLayer = window.dataLayer || [];
  window.gtag = function () { window.dataLayer.push(arguments); };
  window.gtag("js", new Date());
  // a shell page ("Loading") counts its view once filled in, under its real title (below)
  window.gtag("config", id, document.getElementById("fill") ? { send_page_view: false } : {});
})();
// The search box: what the text is (a block, a tx, an address, a token's name) as it's typed or pasted, in a box under it.
// Only an address asks the server (/hint/<address>, cached 60 s), whether it's a token, a contract or a wallet.
(() => {
  const form = document.querySelector("header form[role=search]"), input = form && form.querySelector("input");
  if (!input) return;
  const box = document.createElement("div");
  box.className = "hint"; box.hidden = true;
  form.append(box);
  const item = (href, kind, label) => {
    const a = document.createElement("a"), t = document.createElement("span");
    a.href = href; t.className = "tag"; t.textContent = kind;
    a.append(t, " ", label);
    return a;
  };
  const put = (el) => { box.replaceChildren(...(el ? [el] : [])); box.hidden = !el; };
  let seq = 0;
  const update = async () => {
    const s = input.value.trim(), my = ++seq;
    if (/^\d{1,12}$/.test(s)) return put(item(`/block/${Number(s)}`, "Block", `#${Number(s).toLocaleString("en-US")}`));
    if (/^0x[0-9a-f]{64}$/i.test(s)) return put(item(`/search?q=${s.toLowerCase()}`, "Transaction", `${s.slice(0, 10)}…${s.slice(-8)}`));
    if (/^0x[0-9a-f]{40}$/i.test(s)) {
      const a = s.toLowerCase();
      put(item(`/address/${a}`, "Address", `${a.slice(0, 8)}…${a.slice(-6)}`));
      try {
        const r = await fetch(`/hint/${a}`, { credentials: "same-origin" });
        const got = r.ok && !r.redirected && new DOMParser().parseFromString(await r.text(), "text/html").body.firstElementChild;
        if (got && my === seq) put(document.importNode(got, true));
      } catch { /* the plain address link stays */ }
      return;
    }
    put(s.length >= 2 && !/^0x[0-9a-f]*$/i.test(s) ? item(`/search?q=${encodeURIComponent(s)}`, "Token", `named “${s}”`) : null);
  };
  input.addEventListener("input", update);
  input.addEventListener("focus", update);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") box.hidden = true;
    if (e.key === "ArrowDown" && !box.hidden) { e.preventDefault(); box.querySelector("a")?.focus(); }
  });
  box.addEventListener("keydown", (e) => { if (e.key === "ArrowUp" || e.key === "Escape") { e.preventDefault(); input.focus(); } });
  form.addEventListener("focusout", () => setTimeout(() => { if (!form.contains(document.activeElement)) box.hidden = true; }, 150));
})();

// Chain charts (charts.ts): a crosshair and readout at the nearest point on hover, or on keyboard focus with the arrow
// keys. Values go in with textContent; the table under each chart has them all without this.
const charts = () => {
  for (const svg of document.querySelectorAll("svg[data-pts]")) {
    let pts;
    try { pts = JSON.parse(svg.dataset.pts); } catch { continue; }
    const tip = svg.parentElement.querySelector(".tip"), xh = svg.querySelector(".xh"), dot = svg.querySelector(".dot");
    if (!tip || !xh || !dot || !pts.length) continue;
    const [val, when, band] = tip.children;
    let at = -1;
    const show = (i) => {
      at = Math.max(0, Math.min(pts.length - 1, i));
      const [x, y, t, v, b] = pts[at];
      for (const [k, n] of [["x1", x], ["x2", x]]) xh.setAttribute(k, n);
      dot.setAttribute("cx", x); dot.setAttribute("cy", y);
      xh.setAttribute("visibility", "visible"); dot.setAttribute("visibility", "visible");
      val.textContent = v; when.textContent = t; band.textContent = b ? `p10 – p90: ${b}` : ""; band.hidden = !b;
      tip.hidden = false;
      const w = svg.getBoundingClientRect().width, px = (x / svg.viewBox.baseVal.width) * w, half = tip.offsetWidth / 2;
      tip.style.left = `${Math.min(Math.max(px, half), w - half)}px`;
    };
    const hide = () => { at = -1; tip.hidden = true; xh.setAttribute("visibility", "hidden"); dot.setAttribute("visibility", "hidden"); };
    svg.addEventListener("pointermove", (e) => {
      const r = svg.getBoundingClientRect(), x = ((e.clientX - r.left) / r.width) * svg.viewBox.baseVal.width;
      let best = 0;
      for (let i = 1; i < pts.length; i++) if (Math.abs(pts[i][0] - x) < Math.abs(pts[best][0] - x)) best = i;
      show(best);
    });
    svg.addEventListener("pointerleave", hide);
    svg.addEventListener("focus", () => show(pts.length - 1));
    svg.addEventListener("blur", hide);
    svg.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      show(at + (e.key === "ArrowRight" ? 1 : -1));
    });
  }
};

const feed = () => {
  // The home page arrives without its lists; the first /live poll, right away, puts them in. Then one /live poll every 5 s while the tab is visible and someone is there (no input for IDLE: polling stops until
  // they move). Each poll's new rows drip in over the next 5 s, newest ending on top; whatever is still queued when the
  // next poll lands goes in at once, so the list is never more than one poll behind. After a gap (hidden tab, sleep,
  // idle, failed polls) the lists are replaced with the current rows instead of replaying what was missed.
  const POLL = 5000, KEEP = 15, IDLE = 15 * 60_000;
  const lists = ["blocks", "txs"].map((id) => { const el = document.getElementById(id); return { el, badge: el && el.closest("section").querySelector(".live"), queue: [], held: false }; });
  const tiles = document.getElementById("tiles"), net = document.getElementById("net");
  if (!lists.every((l) => l.el) || !tiles) return;
  document.documentElement.classList.add("js");
  let off = false, idle = false, busy = false, seen = Date.now(), lastOk = 0, timer = 0; // lastOk 0: the first poll fills the lists at once
  // each list's badge: Paused while pointed at (that list only) or idle, Reconnecting while /live fails, else Live
  const show = (l) => {
    if (!l.badge) return;
    const s = off ? "off" : l.held || idle ? "paused" : "live";
    l.badge.hidden = false; l.badge.dataset.state = s;
    l.badge.querySelector("span").textContent = s === "live" ? "Live" : s === "paused" ? "Paused" : "Reconnecting";
  };
  lists.forEach(show);
  for (const l of lists) {
    const hold = (on) => { l.held = on; show(l); };
    l.el.addEventListener("pointerenter", () => hold(true));
    l.el.addEventListener("pointerleave", () => hold(false));
    l.el.addEventListener("focusin", () => hold(true));
    l.el.addEventListener("focusout", () => hold(false));
  }

  // ages: "3 s ago", kept current
  const ago = (ts) => {
    const s = Math.max(0, Math.round(Date.now() / 1000 - ts));
    return s < 60 ? `${s} s ago` : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86400)} d ago`;
  };
  const tick = (root) => root.querySelectorAll("time.age[data-ts]").forEach((t) => { t.textContent = ago(Number(t.dataset.ts)); });
  setInterval(() => { if (!document.hidden) tick(document); }, 1000);

  const put = (l, row) => { tick(row); row.classList.add("in"); l.el.prepend(row); while (l.el.children.length > KEEP) l.el.lastElementChild.remove(); };
  // drip: one queued row at a time, oldest first, spread over the poll interval
  const drip = (now) => {
    for (const l of lists) {
      if (l.held || !l.queue.length || now - (l.at || 0) < l.every) continue;
      l.at = now;
      put(l, l.queue.shift());
    }
    requestAnimationFrame(drip);
  };
  requestAnimationFrame(drip);

  const poll = async () => {
    clearTimeout(timer); timer = 0;
    if (document.hidden || idle || busy) return;
    busy = true;
    const gap = Date.now() - lastOk > 2 * POLL;
    try {
      const r = await fetch("/live", { cache: "no-store", credentials: "same-origin" });
      if (!r.ok || r.redirected) throw new Error(String(r.status));
      const doc = new DOMParser().parseFromString(await r.text(), "text/html");
      // the tiles and the Network table (recomputed every 15 s on the server)
      for (const [mine, id] of [[tiles, "tiles"], [net, "net"]]) {
        const got = doc.getElementById(id);
        if (mine && got) mine.replaceChildren(...[...got.children].map((c) => document.importNode(c, true)));
      }
      for (const l of lists) {
        const got = doc.getElementById(l.el.id);
        if (!got) throw new Error("no rows");
        const rows = [...got.children].map((c) => document.importNode(c, true)); // newest first
        if ((gap && !l.held) || !l.el.querySelector("[data-o]")) { // the page's first rows, or back after a gap: the current rows, at once
          l.queue = [];
          rows.slice(0, KEEP).forEach(tick);
          l.el.replaceChildren(...rows.slice(0, KEEP));
          continue;
        }
        if (!l.held) while (l.queue.length) put(l, l.queue.shift()); // last poll's leftovers, at once
        const last = l.queue.at(-1) ?? l.el.firstElementChild, top = last ? Number(last.dataset.o) : 0;
        l.queue.push(...rows.filter((c) => Number(c.dataset.o) > top).reverse());
        const cap = l.held ? KEEP : 60; // paused: older ones would scroll off anyway; else ~5 s of blocks, at the chain's pace
        if (l.queue.length > cap) l.queue.splice(0, l.queue.length - cap);
        l.every = POLL / (l.queue.length + 1);
      }
      lastOk = Date.now(); off = false;
    } catch {
      off = true;
    }
    busy = false;
    lists.forEach(show);
    if (!document.hidden && !idle) timer = setTimeout(poll, off ? (lastOk ? Math.min(30_000, 2 * POLL + (Date.now() - lastOk)) : 2 * POLL) : POLL);
  };
  const wake = () => {
    seen = Date.now();
    if (idle) { idle = false; lists.forEach(show); }
    if (!timer && !document.hidden) poll();
  };
  for (const e of ["pointermove", "pointerdown", "keydown", "scroll", "touchstart"]) addEventListener(e, () => { seen = Date.now(); if (idle) wake(); }, { passive: true });
  setInterval(() => { if (!idle && Date.now() - seen > IDLE) { idle = true; clearTimeout(timer); timer = 0; lists.forEach(show); } }, 30_000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) wake(); });
  poll(); // the page comes without its lists (pages.ts home): fetch them now
};
// Pages come as a shell and fill in after (index.ts): the same URL again with x-rhx-fill, whose <main> goes in here, then
// the charts and the live feed start on it. A redirect (search, an old link) moves the address bar along.
(async () => {
  const fill = document.getElementById("fill");
  if (fill) {
    try {
      const r = await fetch(fill.dataset.src, { headers: { "x-rhx-fill": "1" }, cache: "no-store", credentials: "same-origin" });
      const doc = new DOMParser().parseFromString(await r.text(), "text/html"), main = doc.querySelector("main");
      if (!main) throw new Error(String(r.status));
      if (r.redirected) history.replaceState(null, "", r.url);
      document.title = doc.title;
      window.gtag?.("event", "page_view", { page_title: doc.title, page_location: location.href });
      document.querySelector("main").replaceWith(document.importNode(main, true));
      const re = doc.querySelector("head > meta[http-equiv=refresh]"); // a page that refreshes itself (an address still indexing)
      if (re) setTimeout(() => location.reload(), (parseInt(re.content, 10) || 60) * 1000);
      if (location.hash) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
    } catch {
      window.gtag?.("event", "page_view", { page_location: location.href });
      fill.replaceChildren(Object.assign(document.createElement("p"), { className: "bad", textContent: "This page didn't load. Try again in a moment." }));
      return;
    }
  }
  // parts a page leaves for after itself (data-frag: a token's early buyers): fetched once, put in its place
  for (const el of document.querySelectorAll("[data-frag]")) {
    fetch(el.dataset.frag, { credentials: "same-origin" }).then(async (r) => {
      const doc = r.ok && !r.redirected && new DOMParser().parseFromString(await r.text(), "text/html");
      el.replaceWith(...(doc ? [...doc.body.childNodes].map((n) => document.importNode(n, true)) : []));
    }).catch(() => el.remove());
  }
  charts();
  feed();
})();
// The chart range links swap the "Chain over time" section in place (/charts?range=, the section alone); the address
// bar follows. Without this script they load the whole page.
document.addEventListener("click", async (e) => {
  const a = e.target instanceof Element && e.target.closest("#chain nav.seg a[href]");
  if (!a || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const url = new URL(a.href), sec = document.getElementById("chain");
  if (!sec) return;
  e.preventDefault();
  sec.classList.add("busy");
  try {
    const r = await fetch(`/charts${url.search}`, { cache: "no-store", credentials: "same-origin" });
    const got = r.ok && !r.redirected && new DOMParser().parseFromString(await r.text(), "text/html").getElementById("chain");
    if (!got) throw new Error(String(r.status));
    sec.replaceWith(document.importNode(got, true));
    history.replaceState(null, "", url.pathname + url.search + url.hash);
    charts();
  } catch {
    location.href = a.href; // the whole page, as without the script
  } finally { sec.classList.remove("busy"); }
});
// Copy links (data-copy: the access token in the footer and on /access); without the script the token text selects in one click.
document.addEventListener("click", (e) => {
  const a = e.target instanceof Element && e.target.closest("[data-copy]");
  if (!a) return;
  e.preventDefault();
  navigator.clipboard?.writeText(a.dataset.copy).then(() => { a.textContent = "copied"; setTimeout(() => { a.textContent = "copy"; }, 1500); }, () => {});
});

// A token-page button with a referral code (data-ref) opens the small dialog first: the code with a copy link, then the button's own
// address. Without the script the button is an ordinary link. Native <dialog>: Escape and the focus trap are the browser's.
document.addEventListener("click", (e) => {
  const t = e.target instanceof Element ? e.target : null, box = document.getElementById("ref");
  if (!t || !box || !(box instanceof HTMLDialogElement)) return;
  if (t === box || t.id === "ref-close" || t.id === "ref-go") { box.close(); return; } // the backdrop is a click on the dialog itself
  const a = t.closest("a[data-ref]");
  if (!a || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  document.getElementById("ref-t").textContent = a.textContent.trim();
  document.getElementById("ref-code").textContent = a.dataset.ref;
  document.getElementById("ref-copy").dataset.copy = a.dataset.ref;
  document.getElementById("ref-note").textContent = a.dataset.note || "";
  document.getElementById("ref-go").href = a.href;
  box.showModal();
});
