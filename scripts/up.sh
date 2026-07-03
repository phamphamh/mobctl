#!/usr/bin/env bash
# Preflight for the mobile driver: make sure the Appium server is up, check the iOS tunnel.
# Idempotent — safe to re-run.  Usage: ./scripts/up.sh
set -uo pipefail

echo "→ Appium server (port 4723)…"
if curl -s -m 3 http://127.0.0.1:4723/status | grep -q '"ready":true'; then
  echo "  ✅ already up"
else
  echo "  … starting"
  nohup appium --port 4723 --log-timestamp --log-level info:debug > /tmp/appium-server.log 2>&1 &
  for i in $(seq 1 20); do
    sleep 1
    curl -s -m 3 http://127.0.0.1:4723/status | grep -q '"ready":true' && { echo "  ✅ ready"; break; }
  done
fi

echo "→ iOS RemoteXPC tunnel (port 42314)…"
TUN=$(curl -s -m 3 http://127.0.0.1:42314/remotexpc/tunnels 2>/dev/null)
if echo "$TUN" | grep -q '"activeTunnels":[1-9]'; then
  echo "  ✅ tunnel active"
elif echo "$TUN" | grep -q '"status":"OK"'; then
  echo "  ⚠️  registry up but 0 tunnels (device not (re)detected). Reconnect the unlocked iPhone,"
  echo "      or restart the tunnel: sudo ./scripts/tunnel.sh"
else
  echo "  ℹ️  No tunnel. On iOS 17.4+ physical devices you may need it. In a DEDICATED terminal (keep it open):"
  echo "      cd $(pwd) && sudo ./scripts/tunnel.sh"
  echo "     (On iOS 18.x, automation often works over plain USB/usbmux with an EMPTY tunnel — try without first.)"
fi
echo "Ready. Drive with: ./bin/mobctl observe | tap | type | swipe | launch | deeplink | assert"
