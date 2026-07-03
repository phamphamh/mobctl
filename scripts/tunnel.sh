#!/usr/bin/env bash
# iOS 17/18 RemoteXPC tunnel, required to drive a physical iPhone via Appium.
# Apple requires root to create the tunnel's network interface.
# Run in a DEDICATED terminal and LEAVE IT OPEN for the whole automation session.
#
#   sudo ./scripts/tunnel.sh
#
set -euo pipefail
echo "→ Starting RemoteXPC tunnel (keep this terminal open)…"
exec appium driver run xcuitest tunnel-creation
