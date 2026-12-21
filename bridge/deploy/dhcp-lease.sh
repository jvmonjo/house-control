#!/bin/sh
# DHCP changes only the dedicated device-facing interface. Never set routes/DNS
# supplied by DHCP or change the address on the private proxy interface.
set -eu
[ "${interface:-}" = tv-lan ] || exit 2
case "$1" in
  deconfig|nak|leasefail)
    ip -4 addr flush dev "$interface" scope global
    ;;
  bound|renew)
    if [ "${serverid:-}" != "$HOUSE_CONTROL_DHCP_SERVER" ] || [ "${subnet:-}" != 255.255.255.0 ]; then
      ip -4 addr flush dev "$interface" scope global
      echo 'House Control ignored a DHCP reply outside its configured household LAN'
      exit 3
    fi
    case "${ip:-}" in
      "$HOUSE_CONTROL_LAN_PREFIX."*) octet=${ip##*.};;
      *) octet=0;;
    esac
    case "$octet" in ''|*[!0-9]*) octet=0;; esac
    if [ "$octet" -le 1 ] || [ "$octet" -ge 255 ] || [ "$ip" = "$HOUSE_CONTROL_NUC_ADDRESS" ]; then
      ip -4 addr flush dev "$interface" scope global
      echo 'House Control ignored an invalid address offer'
      exit 4
    fi
    [ -z "$(ip -4 route show default)" ] && [ -z "$(ip -6 route show default)" ] || exit 5
    current=$(ip -o -4 addr show dev "$interface" scope global | awk '{print $4}')
    if [ "$current" != "$ip/24" ]; then
      ip -4 addr flush dev "$interface" scope global
      ip -4 addr add "$ip/24" dev "$interface"
    fi
    echo "House Control LAN lease $1 on tv-lan"
    ;;
esac
