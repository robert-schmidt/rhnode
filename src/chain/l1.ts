// Our own L1 (Ethereum) node's sync state, for src/l1proxy.ts: it is asked first, but only while it follows the head.
// A node that is still syncing answers with an old head and empty logs instead of errors, and Nitro would take that for
// the truth. Probed every 10 s against the public endpoints' head: on at the first good probe, off after L1_BAD_PROBES
// bad ones in a row (default 3). Bad: no answer, more than L1_MAX_BEHIND blocks behind (default 2; L1 makes a block
// every 12 s), or a head that hasn't moved for 2 min (caught even while the reference is down). A reference that fails
// keeps the last distance, as in ./nitro.ts.
export const L1_MAX_BEHIND = Number(process.env.L1_MAX_BEHIND ?? 2);
const BAD_PROBES = Number(process.env.L1_BAD_PROBES ?? 3), STALL_MS = 120_000;
export const l1 = { head: null as number | null, behind: null as number | null, on: false, bad: 0, moved: 0 };

/** One probe's outcome: our node's head (null: no answer) and the public endpoints' (null: no answer). */
export function l1Step(head: number | null, ref: number | null, now: number): void {
  if (head == null) l1.head = null;
  else {
    if (head !== l1.head) l1.moved = now;
    l1.head = head;
    if (ref != null) l1.behind = Math.max(0, ref - head);
  }
  const why = l1.head == null ? "no answer" : l1.behind == null ? "no reference yet" : l1.behind > L1_MAX_BEHIND
    ? `${l1.behind} behind` : now - l1.moved >= STALL_MS ? `head stuck at ${l1.head}` : "";
  l1.bad = why ? l1.bad + 1 : 0;
  if (!why && !l1.on) { l1.on = true; console.log(`[l1] our node is at the head (${l1.behind} behind): using it`); }
  else if (why && l1.on && l1.bad >= BAD_PROBES) { l1.on = false; console.warn(`[l1] our node is not at the head (${why}, ${l1.bad} probes): public endpoints answer`); }
}
