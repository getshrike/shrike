#!/usr/bin/env bash
# Prepare reproducible benchmark inputs.
#   SHRIKE_BENCH_WORK=... benchmarks/setup.sh
# Re-running is idempotent: pinned repos are cloned once, tools installed once.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="${SHRIKE_BENCH_WORK:-/tmp/opencode/bench-v2}"
TOOLS="$WORK/tools"
REPOS="$WORK/repos"

mkdir -p "$TOOLS" "$REPOS" "$WORK/cache"

# Exact versions. Updating a pin is a benchmark change and must be recorded in
# the result artifact; do not silently float to latest.
TOOL_SPECS=(
  "fallow@3.46.0"
  "knip@6.47.0"
  "depcheck@1.4.7"
  "ts-prune@0.10.3"
  "ts-unused-exports@11.0.1"
  "typescript@5.9.3"
)

if [ ! -x "$TOOLS/node_modules/.bin/knip" ] || [ ! -x "$TOOLS/node_modules/.bin/fallow" ]; then
  echo "installing pinned competitor tools"
  (cd "$TOOLS" && npm init -y >/dev/null 2>&1 && \
    npm install --ignore-scripts --no-audit --no-fund "${TOOL_SPECS[@]}")
else
  echo "competitor tools: present"
fi

clone() {
  local name="$1" tag="$2" url="$3"
  if [ -d "$REPOS/$name/.git" ]; then
    echo "$name: already cloned"
    return
  fi
  echo "$name: cloning $url @ $tag"
  git clone --depth 1 --branch "$tag" "$url" "$REPOS/$name"
  (cd "$REPOS/$name" && npm install --prefer-offline --ignore-scripts --no-audit --no-fund) || \
    echo "$name: dependency install skipped (analysis still runs without node_modules)"
}

clone preact 10.25.4 https://github.com/preactjs/preact.git
clone fastify v5.2.1 https://github.com/fastify/fastify.git
clone zod v3.24.2 https://github.com/colinhacks/zod.git
clone query v5.90.3 https://github.com/TanStack/query.git
clone vite v8.0.1 https://github.com/vitejs/vite.git

echo
echo "Corpus ready under $WORK"
echo "Run: node benchmarks/run.mjs --work $WORK --out benchmarks/results/result.json"
