#!/usr/bin/env bash
# Score every finished run: score-all.sh [small|medium|large|<size>-<arm> ...]
set -u
cd /tmp/opencode/shrike-eval
mkdir -p results
targets=("$@")
if [ ${#targets[@]} -eq 0 ]; then targets=(small-shrike small-llm medium-shrike medium-llm large-shrike large-llm); fi
for t in "${targets[@]}"; do
  size="${t%%-*}"
  echo "=== $t (manifest $size) ==="
  timeout 900 python3 score.py "projects/$t" "manifests/$size.json" | tee "results/$t.json"
done
