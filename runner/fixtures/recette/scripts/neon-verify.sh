#!/bin/bash
# Deterministic check of the POC profile, run on the candidate tree inside the no-network verify container.
set -euo pipefail
shopt -s globstar nullglob

status=docs/neon-poc/status.md
if [[ ! -f $status ]]; then
  echo "missing $status"
  exit 1
fi
if ! grep -Eq '^Status: (Pending|Ready|Available)$' "$status"; then
  echo "$status: the status must be Pending, Ready or Available"
  exit 1
fi
for file in docs/neon-poc/**/*.md; do
  if ! head -n 1 "$file" | grep -q '^# '; then
    echo "$file: the first line must be a level-1 heading"
    exit 1
  fi
done
echo "docs-poc verification passed"
