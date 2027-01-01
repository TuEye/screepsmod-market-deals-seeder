#!/usr/bin/env bash
set -euo pipefail
target=${1:-0.2.0}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
export HOME="$work/home" YARN_CACHE_FOLDER="$work/cache"
mkdir -p "$HOME" deps/node/bin fixture
ln -s "$(command -v node)" deps/node/bin/node
npm install --prefix tools --no-audit --no-fund --ignore-scripts yarn@1.22.22
ln -s "$work/tools/node_modules/yarn" deps/yarn
curl -fsSL --retry 3 https://github.com/screepers/screeps-launcher/releases/download/v1.17.0/screeps-launcher_linux_amd64 -o launcher
echo 'd665eadcafad02e8424062ee8cbc45f2e5180c845c526cf700c5f7075a01d5d9  launcher' | sha256sum -c -
chmod +x launcher

# Reproduce a wildcard locked to 0.1.0 using a cache containing only that release.
export YARN_REGISTRY=https://registry.npmjs.org
echo '{"private":true,"dependencies":{"screepsmod-market-deals-seeder":"0.1.0"}}' >package.json
deps/yarn/bin/yarn install --ignore-scripts
echo '{"private":true,"dependencies":{"screepsmod-market-deals-seeder":"*"}}' >package.json
deps/yarn/bin/yarn install --offline --ignore-scripts
grep -F 'screepsmod-market-deals-seeder@*:' yarn.lock
version() { node -p "require('./node_modules/screepsmod-market-deals-seeder/package.json').version"; }
test "$(version)" = 0.1.0

# Only dependency resolution and mods.json are under test. Avoid a native engine build.
echo '{"name":"screeps","version":"4.3.4"}' >fixture/package.json
cat >config.yml <<CONFIG
nodeVersion: $(node -v)
version: file:./fixture
pinnedPackages: null
mods:
  - screepsmod-market-deals-seeder
extraPackages:
  screepsmod-market-deals-seeder: "$target"
CONFIG
for pass in upgrade repeat; do
  ./launcher apply
  echo "$pass installed $(version)"
  test "$(version)" = "$target"
  grep -F "screepsmod-market-deals-seeder@$target:" yarn.lock
  grep -F 'node_modules/screepsmod-market-deals-seeder/index.js' mods.json
done
