#!/usr/bin/env bash
# Shell 胶水层：cron / 守护脚本不用记 node 路径，直接调这个。
# 用法: scripts/bridge.sh task add --kind demo --title "示例"
#       scripts/bridge.sh guard emit --name wechat.offline --level warn
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
export BRIDGE_DATA="${BRIDGE_DATA:-$ROOT/data/bridge.json}"
exec node "$ROOT/src/cli.ts" "$@"
