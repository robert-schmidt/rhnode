// The explorer on its own (compose profile `explorer`): its pages over this stack's ClickHouse and Redis, and UPSTREAM_HTTP
// for what only an RPC knows. ponytail: no TLS and no request limit of its own; put a proxy in front to publish it.
import http from "node:http";
import { cfg } from "../config.ts";
import { workload } from "../ch.ts";
import { upstream } from "../chain/upstream.ts";
import { explorer } from "./index.ts";

const up = upstream(cfg.upstreamHttp, { attempts: 3 });
http.createServer((req, res) => void workload.run("bulk", async () => {
  try {
    const url = URL.parse(req.url ?? "/", "http://x"); // null, not a throw, for a path like "//"
    if (url && await explorer(req, res, url, (m, p) => up.forward(m, p))) return;
    res.writeHead(url ? 404 : 400).end();
  } catch (e) {
    console.warn(`[explorer] ${(e as Error).message}`);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
})).listen(8080, () => console.log("[explorer] listening on :8080"));
