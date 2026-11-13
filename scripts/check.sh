#!/bin/sh
# One command for typecheck and tests, run side by side. Quiet on success, short on failure.
# Optional arguments limit the tests, for example: scripts/check.sh 'src/media/**/*.test.ts'
cd "$(dirname "$0")/.." || exit 1
dir=$(mktemp -d); trap 'rm -rf "$dir"' EXIT
[ $# -gt 0 ] || set -- 'src/**/*.test.ts'
npx tsc --noEmit >"$dir/types" 2>&1 & types=$!
node --test "$@" >"$dir/tests" 2>&1 & tests=$!
bad=0
wait $types || { bad=1; echo "TYPECHECK FAILED"; head -40 "$dir/types"; }
wait $tests || { bad=1; echo "TESTS FAILED"; grep -A15 -E "^ *✖" "$dir/tests" | head -80; }
grep -E "^ℹ (pass|fail|skipped|duration_ms)" "$dir/tests"
exit $bad
