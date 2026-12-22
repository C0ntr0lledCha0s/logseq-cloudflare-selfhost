#!/usr/bin/env bash
# Usage: fetch-upstream.sh <dest-dir> [ref]
# Clones logseq/logseq at ref (default: UPSTREAM_REF) into a fresh dir and applies patches/*.patch.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dest="${1:?usage: fetch-upstream.sh <dest-dir> [ref]}"
ref="${2:-$(tr -d '[:space:]' < "$repo_root/UPSTREAM_REF")}"
patches_dir="${PATCHES_DIR:-$repo_root/patches}"
upstream_url="https://github.com/logseq/logseq.git"

if [ -e "$dest" ] && [ -n "$(ls -A "$dest" 2>/dev/null)" ]; then
  echo "refusing: $dest is not empty" >&2
  exit 1
fi

created=0
[ -e "$dest" ] || created=1
mkdir -p "$dest"
dest="$(cd "$dest" && pwd)"

# On any failure (fetch, checkout, a patch that doesn't apply, a signal), leave
# nothing behind: remove dest if this run created it, or empty it if it was an
# empty dir we were given. Success keeps dest, since it is the output.
cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    if [ "$created" -eq 1 ]; then
      rm -rf "$dest"
    else
      find "$dest" -mindepth 1 -delete 2>/dev/null || true
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

git -C "$dest" init -q
git -C "$dest" remote add origin "$upstream_url"
git -C "$dest" fetch -q --depth 1 origin "$ref"
git -C "$dest" checkout -q FETCH_HEAD

shopt -s nullglob
patches=("$patches_dir"/*.patch)
n=${#patches[@]}
i=0
for patch in ${patches[@]+"${patches[@]}"}; do
  i=$((i + 1))
  name="$(basename "$patch")"
  # Capture git's reason (from the check, or from the real apply, which can
  # fail too) so it goes to stderr with the failure, not to stdout.
  if ! reason="$(git -C "$dest" apply --check "$patch" 2>&1)" ||
    ! reason="$(git -C "$dest" apply "$patch" 2>&1)"; then
    {
      echo "patch failed: $name (patch $i of $n, upstream $ref)"
      printf '%s\n' "$reason" | sed 's/^/  /'
      echo "fix: if main has moved since this branch was cut, merge it (git fetch origin && git merge origin/main) and run again; if the upstream ref or an earlier patch changed, rebase $name onto upstream $ref with the patches before it applied, then regenerate it."
    } >&2
    exit 1
  fi
  echo "applied $name"
done
