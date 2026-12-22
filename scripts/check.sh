#!/usr/bin/env bash
# Usage: check.sh [--upstream]
# The lanes' gate (see docs/lanes/README.md). Runs every check this checkout can run, names each
# check it skipped and why, warns naming each scripts test that skipped itself, and exits 1 if
# any check that ran failed. Two checks only inform: the raw write inventory lists semantic.cljs
# writes that run outside authored-write!/atomic-write! (scripts/list-raw-writes.mjs), and the
# patch-number check warns when patches/ numbers clash with or skip numbers on origin/main and other
# fetched branches (scripts/patch-numbers.mjs). Both print in the summary and never fail the gate,
# as does a warning that the release bundle's timings ran on a busy machine (load of half the cores).
#   --upstream  also run upstream db-sync's own suite in .upstream (needed when patches/ changed),
#               then query its release bundle (scripts/release-query-check.mjs) when it is built
# CHECK_ROOT overrides the repository root (for tests).
set -uo pipefail

root="${CHECK_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$root" || exit 1

upstream=0
for arg in "$@"; do
  case "$arg" in
    --upstream) upstream=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

failed=0
results=()

run() {
  local name="$1"
  shift
  echo "== $name"
  if "$@"; then
    results+=("ok       $name")
  else
    results+=("FAILED   $name")
    failed=1
  fi
}

skip() {
  results+=("skipped  $1 ($2)")
}

[ -d node_modules ] || npm ci --silent
# The release check's timing bounds are wall-clock: another lane's bench on the same machine slows
# them without any code change. The load is read before this gate's own suites add to it, and the
# summary warns when it is at least half the cores.
busy=""
load="${CHECK_LOADAVG:-$(cut -d' ' -f1 /proc/loadavg 2>/dev/null || echo 0)}"
cores="${CHECK_NPROC:-$(nproc 2>/dev/null || echo 1)}"
if awk -v l="$load" -v c="$cores" 'BEGIN { exit !(l >= c / 2) }'; then busy="$load on $cores cores"; fi
# With --upstream, upstream's suite runs first: scripts/build.sh deletes worker/dist/worker-test.js
# and this suite rebuilds it, so the scripts tests that need it (bench, release bundle) run
# rather than skip themselves.
if [ "$upstream" = 1 ]; then
  if [ -d .upstream/deps/db-sync ]; then
    run "upstream db-sync tests" bash -c 'cd .upstream/deps/db-sync && pnpm test'
    # Queries the release bundle deploy ships (its Datascript seeds from the test build just
    # compiled). It tests the bundle as last built: rebuild with scripts/build.sh after a patch change.
    if [ -f .upstream/deps/db-sync/worker/dist/worker/main.js ]; then
      if [ -n "$busy" ]; then
        load_warning="WARNING  the release bundle's timings ran at load $busy (other work shared the machine when the gate started); re-run them on an idle machine before you read a timing failure as a regression"
      fi
      run "release bundle query check" node scripts/release-query-check.mjs .upstream
    else
      skip "release bundle query check" "release bundle missing: scripts/build.sh .upstream"
    fi
  else
    skip "upstream db-sync tests" ".upstream missing: scripts/fetch-upstream.sh .upstream && scripts/build.sh .upstream"
  fi
fi

# The scripts' tests print TAP here (stdout is a pipe), so a test that skipped itself, for
# example because the last build removed what it needs, can be named in the summary.
tests_log="$(mktemp)"
raw_log="$(mktemp)"
patch_log="$(mktemp)"
trap 'rm -f "$tests_log" "$raw_log" "$patch_log"' EXIT
run "scripts unit tests" bash -c 'npm test 2>&1 | tee "$1"; exit "${PIPESTATUS[0]}"' _ "$tests_log"
skipped_tests=()
while IFS= read -r line; do
  skipped_tests+=("$line")
done < <(sed -nE 's/^[[:space:]]*ok [0-9]+ - (.*) # SKIP[[:space:]]*(.*)$/\1\t\2/p' "$tests_log")

# Writes in the patched semantic handler that run outside authored-write!/atomic-write!: a guard
# or stamp added to either wrapper doesn't reach them (LC-104: delete-node! from patch 0011 to PR
# 39). It reads .upstream as last fetched, so re-run scripts/fetch-upstream.sh after a patch change.
if [ -f .upstream/deps/db-sync/src/logseq/db_sync/worker/handler/semantic.cljs ]; then
  run "raw write inventory" bash -c 'node scripts/list-raw-writes.mjs .upstream | tee "$1"; exit "${PIPESTATUS[0]}"' _ "$raw_log"
else
  skip "raw write inventory" ".upstream missing: scripts/fetch-upstream.sh .upstream"
fi

# Parallel lanes number patches independently (LC-116). Exit 3 means it could not compare (no
# fetched origin/main, e.g. offline), with the reason on a "skip:" line.
echo "== patch numbers"
node scripts/patch-numbers.mjs >"$patch_log" 2>&1
patch_status=$?
cat "$patch_log"
case "$patch_status" in
  0) results+=("ok       patch numbers") ;;
  3) skip "patch numbers" "$(sed -n 's/^skip: //p' "$patch_log" | tail -n 1)" ;;
  *) results+=("FAILED   patch numbers"); failed=1 ;;
esac

if [ -f connector/vendor/openapi.json ] && [ -f connector/vendor/semantic_api_tools.mjs ]; then
  [ -d connector/node_modules ] || npm --prefix connector ci --silent
  run "connector tests" npm --prefix connector test
  run "connector typecheck" npm --prefix connector run typecheck
  run "tools manifest" node connector/scripts/check-tools-manifest.mjs
  run "skill build tests" node --test connector/scripts/build-skill.test.mjs
  run "served skill is current" node connector/scripts/build-skill.mjs
else
  skip "connector tests, typecheck, tools manifest, skill checks" \
    "connector/vendor missing: scripts/fetch-upstream.sh .upstream && scripts/build.sh .upstream && scripts/vendor-upstream-api.sh .upstream"
fi

if command -v tofu >/dev/null 2>&1; then
  run "tofu fmt" tofu -chdir=infra fmt -check -recursive
else
  skip "tofu fmt" "tofu not installed"
fi

echo
echo "== summary"
printf '%s\n' "${results[@]}"
raw_writes="$(grep -c '^  - ' "$raw_log" || true)"
if [ "${raw_writes:-0}" -gt 0 ]; then
  echo "NOTE     $raw_writes write(s) in semantic.cljs run outside authored-write!/atomic-write!; a guard added to either wrapper doesn't reach them:"
  grep '^  - ' "$raw_log"
fi
grep '^WARNING' "$patch_log" || true
[ -n "${load_warning:-}" ] && echo "$load_warning"
# A skipped test proves nothing, so the gate names each one. It warns rather than fails: a
# checkout without a build can still run the rest.
if [ "${#skipped_tests[@]}" -gt 0 ]; then
  echo "WARNING  scripts unit tests skipped ${#skipped_tests[@]} test(s); a skipped test proves nothing:"
  for entry in "${skipped_tests[@]}"; do
    name="${entry%%$'\t'*}"
    reason="${entry#*$'\t'}"
    if [ -n "$reason" ]; then echo "  - $name ($reason)"; else echo "  - $name"; fi
  done
fi
exit "$failed"
