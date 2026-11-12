#!/bin/sh
# One command for typecheck and tests. Quiet on success, short on failure.
cd "$(dirname "$0")/.." || exit 1
log=$(mktemp); trap 'rm -f "$log"' EXIT
npx tsc --noEmit >"$log" 2>&1 || { echo "TYPECHECK FAILED"; head -40 "$log"; exit 1; }
npm test --silent >"$log" 2>&1 || { echo "TESTS FAILED"; grep -A15 -E "^ *✖" "$log" | head -80; exit 1; }
grep -E "^ℹ (pass|skipped|duration_ms)" "$log"
