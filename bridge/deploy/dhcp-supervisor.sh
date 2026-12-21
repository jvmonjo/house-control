#!/bin/sh
# Rejoin the current app namespace after the owner container has restarted in Docker.
# The watchdog never contacts the device interface or cloud; it checks only the app's
# configured private Web listener inside the shared namespace.
set -eu
[ -n "${HOUSE_CONTROL_PROXY_ADDRESS:-}" ]
busybox udhcpc -f -B -R -o -O subnet -O lease -i tv-lan -s /usr/local/bin/hc-dhcp-lease -p /tmp/dhcpc.pid &
client=$!
cleanup() {
  kill -TERM "$client" 2>&1 || true
  wait "$client" || true
}
trap cleanup EXIT
trap 'exit 0' INT TERM
misses=0
while kill -0 "$client" 2>&1; do
  sleep 3
  if node -e 'fetch("http://"+process.env.HOUSE_CONTROL_PROXY_ADDRESS+":8099/api/health",{signal:AbortSignal.timeout(1500)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'; then
    misses=0
  else
    misses=$((misses + 1))
    if [ "$misses" -ge 6 ]; then
      echo 'House Control private namespace unavailable; restarting the DHCP helper'
      exit 3
    fi
  fi
done
wait "$client"
