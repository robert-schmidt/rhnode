#!/bin/sh
# Every 2 minutes (ops/rhnode-heal.timer): bring the stack back after a reboot or a failure, with no one at the box.
# The NVMe on USB can enumerate after the boot-time mount gave up, and Docker won't start without it (RequiresMountsFor).
# `up -d --no-recreate` starts what isn't running and never touches a running container, even one whose definition
# changed (that's ops/deploy.sh's job), except Nitro below. Skips while a deploy holds the lock.
# To stop the stack on purpose: `systemctl stop rhnode-heal.timer` first.
set -u
cd "$(dirname "$0")/.."
exec 9>/tmp/rhnode-ops.lock; flock -n 9 || exit 0
DATA=$(grep -s '^DATA_MOUNT=' .env | cut -d= -f2)
if [ -n "$DATA" ] && ! mountpoint -q "$DATA"; then mount "$DATA" || { echo "$DATA not mountable yet"; exit 0; }; fi
systemctl is-active -q docker || systemctl start docker
running=$(docker compose ps --status running --services 2>/dev/null)
missing=$(docker compose config --services | grep -vxF "$running")
if [ -n "$missing" ]; then echo "not running: $(echo $missing); starting"; docker compose up -d --no-recreate; fi

# The L1 pair (profile l1, 2026-11-27): Docker restarts a Geth or Lighthouse that crashed, not one that stopped
# answering. l1proxy routes around it (src/chain/l1.ts), so nothing breaks, and nothing brings it back either. Asked from
# inside l1proxy (no port is published): no answer on 5 runs in a row (10 min) = restart, at most once an hour each.
# A syncing node does answer (Geth with block 0, Lighthouse its version), so a sync is never interrupted.
if echo "$running" | grep -qx l1proxy; then
  L=/run/rhnode-l1; mkdir -p $L; now=$(date +%s)
  for p in 'l1geth http://l1geth:8545 {"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' 'l1beacon http://l1beacon:5052/eth/v1/node/version'; do
    set -- $p; svc=$1
    echo "$running" | grep -qx "$svc" || continue
    if docker compose exec -T l1proxy node -e 'const [u, b] = process.argv.slice(1); fetch(u, { signal: AbortSignal.timeout(8000), ...(b ? { method: "POST", headers: { "content-type": "application/json" }, body: b } : {}) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))' "$2" ${3:+"$3"} </dev/null; then
      rm -f $L/$svc.fails; continue
    fi
    n=$(( $(cat $L/$svc.fails 2>/dev/null || echo 0) + 1 )); echo $n > $L/$svc.fails
    [ $n -ge 5 ] && [ $((now - $(cat $L/$svc.restarted 2>/dev/null || echo 0))) -ge 3600 ] || { echo "$svc: no answer ($n in a row)"; continue; }
    echo "$svc: no answer on $n checks in a row; restarting"
    echo $now > $L/$svc.restarted; rm -f $L/$svc.fails
    docker compose restart -t 60 $svc
  done
fi

# Nitro (2026-11-01, after the kernel OOM-killed it at 12:24 UTC and it replayed ~49K unsaved blocks): Docker restarts a
# crashed Nitro, but not a stuck one, and a kill loses the state it hadn't persisted. So a clean restart (SIGINT, it
# persists first; stop_grace_period 5m) when its head hasn't moved for 10 min (the chain moves ~10 blocks a second), or
# before the kernel would kill it: ≥85% of its memory cap, or under 3 GB available on the box. At most one restart per
# 30 min and 3 per 6 h; after that it's left alone, and /health shows it. Log: journalctl -u rhnode-heal.
# 95% / 1 GB was too late (2026-11-03 03:42): the kernel killed Nitro at 18.3 GB (87% of 21) when a ClickHouse spike took
# the box's last ~7 GB between two 2-minute checks; it replayed ~47K blocks. Nitro grows ~0.3 GB an hour (16.2 GB at
# 21:07, 17.8 at 02:36), so 85% is a clean restart every few hours at most.
echo "$running" | grep -qx nitro || exit 0
S=/run/rhnode-nitro; mkdir -p $S; now=$(date +%s)
ip=$(grep -s '^NODE_BIND=' .env | cut -d= -f2); case "${ip:-0.0.0.0}" in 0.0.0.0) ip=127.0.0.1;; esac
head=$(curl -s -m 10 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' "http://$ip:8547" | grep -oE '0x[0-9a-f]+')
head=$((${head:-0}))
# any change counts as moving: after a kill it resumes below the head it had, then climbs
[ "$head" != "$(cat $S/head 2>/dev/null)" ] && { echo $head > $S/head; echo $now > $S/moved; }
[ -f $S/moved ] || echo $now > $S/moved
mem=$(docker stats --no-stream --format '{{.MemPerc}}' rhnode-nitro-1 | tr -d '%' | cut -d. -f1)
avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
why=""
[ $((now - $(cat $S/moved))) -ge 600 ] && why="head stuck at $head for $(( (now - $(cat $S/moved)) / 60 )) min"
[ "${mem:-0}" -ge 85 ] && why="memory at ${mem}% of its cap"
[ "$avail" -lt 3000 ] && why="${avail} MB available on the box (nitro at ${mem}%)"
# 85% comes every few hours (its caches outgrow it), sometimes in a chain burst, and then Nitro can't catch up
# (2026-11-05 05:50: only capping ClickHouse let it). So from 75% it restarts early, at a good moment: at the tip and
# the chain quiet (under 60 Ggas/h over 10 min, against ~25 quiet and 100-250 in a burst). 85% stays the hard limit.
if [ -z "$why" ] && [ "${mem:-0}" -ge 75 ]; then
  tip=$(curl -s -m 10 -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' https://rpc.mainnet.chain.robinhood.com | grep -oE '0x[0-9a-f]+')
  gas=$(docker compose exec -T clickhouse clickhouse-client -q "SELECT toUInt32(sum(gas_used) / 1e9 * 6) FROM rhnode.raw_txs WHERE time > now() - 600" 2>/dev/null)
  [ -n "$tip" ] && [ $(( $tip - head )) -lt 50 ] && [ "${gas:-999}" -lt 60 ] && why="memory at ${mem}%, at the tip, chain quiet (${gas} Ggas/h)"
fi
[ -z "$why" ] && exit 0
recent=$(awk -v t=$((now - 21600)) '$1 > t' $S/restarts 2>/dev/null | wc -l)
last=$(tail -1 $S/restarts 2>/dev/null | cut -d' ' -f1)
if [ $((now - ${last:-0})) -lt 1800 ] || [ "$recent" -ge 3 ]; then echo "nitro: $why; not restarting ($recent restarts in 6 h, last $(( (now - ${last:-0}) / 60 )) min ago)"; exit 0; fi
echo "nitro: $why; clean restart"
echo "$now $why" >> $S/restarts
docker compose restart nitro
echo $now > $S/moved
