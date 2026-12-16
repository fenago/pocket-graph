#!/bin/bash
# Every PocketGraph test. Needs bun. All run; exits non-zero when any fails.
cd "$(dirname "$0")/.." || exit 1
failed=()
for t in test/*-selftest.ts; do echo "== $(basename "$t" -selftest.ts)"; bun "$t" || failed+=("$t"); done
[ ${#failed[@]} -gt 0 ] && { echo "FAILED: ${failed[*]}"; exit 1; }
echo "All PocketGraph tests passed."
