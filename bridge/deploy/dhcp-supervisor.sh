#!/bin/sh
# Supervise the network namespace, never the web process or another service.
set -eu
ns=$(readlink /proc/self/ns/net)
proxy=${HOUSE_CONTROL_PROXY_ADDRESS:?}
lan=tv-lan
log(){ echo "House Control LAN $* ns=$ns"; }
namespace_ok(){
  ip link show dev "$lan" >/tmp/tv-lan.probe 2>&1 || { reason=tv-lan-missing; return 1; }
  ip -o -4 addr show scope global | awk -v want="$proxy" -v lan="$lan" '{ split($4,a,"/"); if ($2!=lan && a[1]==want) found=1 } END { exit !found }' || { reason=private-address-missing; return 1; }
  # Extra Docker networks (e.g. Navidrome's) add a default route that would
  # give this namespace direct internet egress, bypassing the cloud-egress
  # proxy. The bridge only needs those subnets, never the default route:
  # remove it and keep the isolation invariant instead of failing.
  ip -4 route del default 2>/dev/null || true
  ip -6 route del default 2>/dev/null || true
  v4=$(ip -4 route show default) && v6=$(ip -6 route show default) || { reason=route-read-failed; return 1; }
  [ -z "$v4" ] && [ -z "$v6" ] || { reason=unexpected-default-route; return 1; }
}
fence(){
  # Never touch the private proxy NIC. Link-down blocks even existing device sockets.
  ip link show dev "$lan" >/tmp/tv-lan.probe 2>&1 || return 0
  ip link set dev "$lan" down || log 'could-not-fence-link'
  ip -4 addr flush dev "$lan" scope global || log 'could-not-clear-lease'
}
if ! namespace_ok; then fence; log "preflight-failed reason=$reason"; exit 3; fi
ip link set dev "$lan" up || { log 'cannot-enable-device-link'; exit 3; }
log 'start mode=namespace'
busybox udhcpc -f -B -R -o -O subnet -O lease -i "$lan" -s /usr/local/bin/hc-dhcp-lease -p /tmp/dhcpc.pid &
client=$!
cleanup(){
  kill -TERM "$client" 2>&1 || true
  wait "$client" || true
  if ip link show dev "$lan" >/tmp/tv-lan.probe 2>&1; then
    ip -4 addr flush dev "$lan" scope global || log 'could-not-clear-lease'
  fi
}
trap cleanup EXIT
trap 'log stopped; exit 0' INT TERM
misses=0
while kill -0 "$client" 2>&1; do
  sleep 3
  if namespace_ok; then
    if [ "$misses" -ne 0 ]; then log "check-recovered after=$misses"; fi
    misses=0
  else
    misses=$((misses + 1)); log "check-failed count=$misses reason=$reason"
    # With an intact interface, fence immediately on unsafe or unknown topology.
    if [ "$reason" != tv-lan-missing ]; then fence; log "device-link-disabled reason=$reason"; exit 3; fi
    # A missing NIC is already safe. Give Docker time to finish its namespace change.
    if [ "$misses" -ge 6 ]; then log "exit-to-rejoin reason=$reason"; exit 3; fi
  fi
done
rc=0; wait "$client" || rc=$?; log "dhcp-exited code=$rc"; [ "$rc" -ne 0 ] || rc=4; exit "$rc"
