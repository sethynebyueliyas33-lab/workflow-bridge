# workflow-bridge 一键安装（Windows PowerShell）
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw "缺 Node，请先装 Node ≥ 22.6: https://nodejs.org" }
node -e 'const [a,b]=process.versions.node.split(".").map(Number); if(a<22||(a===22&&b<6)){console.error("Node 版本太旧，需要 ≥22.6");process.exit(1)}'
New-Item -ItemType Directory -Force data | Out-Null
if (-not (Test-Path .env)) { Copy-Item .env.example .env }
node --test "test/*.test.ts"
node src/cli.ts doctor
Write-Host "装好了：node src/cli.ts serve  然后打开 http://127.0.0.1:8787"
