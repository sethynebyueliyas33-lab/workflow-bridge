#!/usr/bin/env bash
# workflow-bridge 一键安装：检查 Node、建数据目录、跑自测、装命令到 ~/.local/bin
set -euo pipefail
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "缺 Node，请先装 Node ≥ 22.6: https://nodejs.org"; exit 1; }
node -e 'const [a,b]=process.versions.node.split(".").map(Number); if(a<22||(a===22&&b<6)){console.error("Node 版本太旧，需要 ≥22.6，当前 "+process.versions.node);process.exit(1)}'
echo "Node $(node -v) OK（运行时零依赖，不用 npm install）"
mkdir -p data "$HOME/.local/bin"
[ -f .env ] || cp .env.example .env
cat > "$HOME/.local/bin/workflow-bridge" <<EOF
#!/usr/bin/env bash
exec node "$PWD/src/cli.ts" "\$@"
EOF
chmod +x "$HOME/.local/bin/workflow-bridge"
node --test "test/*.test.ts"
"$HOME/.local/bin/workflow-bridge" doctor
echo
echo "装好了。下一步："
echo "  workflow-bridge task add --kind demo --title \"第一个任务\""
echo "  workflow-bridge serve   # 打开 http://127.0.0.1:8787 看工作台"
echo "若提示 command not found，把 ~/.local/bin 加进 PATH，或直接用 ./scripts/bridge.sh"
