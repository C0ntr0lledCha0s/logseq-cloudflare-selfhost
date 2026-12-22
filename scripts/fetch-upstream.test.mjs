import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const self = fileURLToPath(import.meta.url);
const script = join(root, "scripts", "fetch-upstream.sh");
const skip = process.env.OFFLINE === "1" ? "OFFLINE=1" : false;
const patchedFile =
  "deps/db-sync/src/logseq/db_sync/worker/handler/personal_access_token.cljs";

function run(dest, env = {}, args = []) {
  return spawnSync(script, [dest, ...args], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });
}

/** A fresh fetch-up-* dir that is removed when the test ends, pass or fail. */
function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "fetch-up-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("applies patches at UPSTREAM_REF", { skip }, (t) => {
  const dest = join(tempDir(t), "up");
  const r = run(dest);
  assert.equal(r.status, 0, r.stderr);
  const src = readFileSync(join(dest, patchedFile), "utf8");
  assert.ok(!src.includes("rtc_2025_07_10"));
  assert.ok(!src.includes("api.logseq.com"));
});

test("fails cleanly when a patch does not apply", { skip }, (t) => {
  const tmp = tempDir(t);
  const patches = join(tmp, "patches");
  cpSync(join(root, "patches"), patches, { recursive: true });
  writeFileSync(
    join(patches, "0002-bad.patch"),
    `--- a/${patchedFile}
+++ b/${patchedFile}
@@ -1,3 +1,3 @@
-this context can never match
+nor this
 neither this
 nor this one
`,
  );
  const dest = join(tmp, "up");
  const r = run(dest, { PATCHES_DIR: patches });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /patch failed: 0002-bad\.patch/);
  assert.equal(existsSync(dest), false);

  // The message says where the bad patch sits in the series the script saw
  // (the shell glob's sorted order), and at which upstream ref.
  const series = readdirSync(patches)
    .filter((n) => n.endsWith(".patch"))
    .sort();
  const k = series.indexOf("0002-bad.patch") + 1;
  const n = series.length;
  const ref = readFileSync(join(root, "UPSTREAM_REF"), "utf8").trim();
  assert.ok(k > 0 && n > k, `0002-bad.patch at ${k} of ${n}`);
  assert.match(
    r.stderr,
    new RegExp(`patch failed: 0002-bad\\.patch \\(patch ${k} of ${n}, upstream ${ref}\\)`),
  );
  // git's own reason, on stderr and indented, not on stdout.
  assert.match(r.stderr, /^ {2}\S.*patch does not apply/m);
  assert.doesNotMatch(r.stdout, /patch does not apply|error:/);
  // The fix: line names both remedies.
  assert.match(r.stderr, /^fix: .*git merge origin\/main/m);
  assert.match(r.stderr, /rebase 0002-bad\.patch onto upstream/);
  // Patches before the bad one still report on stdout, and nothing after it.
  const applied = r.stdout.split("\n").filter((l) => l.startsWith("applied "));
  assert.deepEqual(
    applied,
    series.slice(0, k - 1).map((p) => `applied ${p}`),
  );
});

// A patch can pass `git apply --check` and still fail in the real apply (a
// write error in dest, say). A git shim first on PATH passes every call through
// to the real git, except the real apply of the first patch, which it fails
// with a known message. That reason must reach stderr, indented under the
// `patch failed:` line, and not stdout.
test("reports the reason when the real apply fails after the check passed", { skip }, (t) => {
  const tmp = tempDir(t);
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  assert.ok(realGit, "no git on PATH");
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  const shim = join(bin, "git");
  writeFileSync(
    shim,
    `#!/usr/bin/env bash
apply=0; check=0
for a in "$@"; do
  [ "$a" = apply ] && apply=1
  [ "$a" = --check ] && check=1
done
last="\${*: -1}"
if [ "$apply" = 1 ] && [ "$check" = 0 ] && [ "$(basename "$last")" = "$SHIM_FAIL_PATCH" ]; then
  echo "error: simulated write failure" >&2
  exit 1
fi
exec "${realGit}" "$@"
`,
  );
  chmodSync(shim, 0o755);
  const series = readdirSync(join(root, "patches"))
    .filter((n) => n.endsWith(".patch"))
    .sort();
  const dest = join(tmp, "up");
  const r = run(dest, {
    PATH: `${bin}:${process.env.PATH}`,
    SHIM_FAIL_PATCH: series[0],
  });
  assert.equal(r.status, 1, r.stderr);
  const name = series[0].replace(/\./g, "\\.");
  assert.match(
    r.stderr,
    new RegExp(`^patch failed: ${name} \\(patch 1 of ${series.length}, upstream \\S+\\)\\n  error: simulated write failure$`, "m"),
  );
  assert.doesNotMatch(r.stderr, /^error: simulated write failure/m, "reason went out uncaptured");
  assert.doesNotMatch(r.stdout, /simulated write failure/);
  assert.equal(existsSync(dest), false);
});

// CI passes the ref as an argument (a bump run passes the new upstream ref),
// and that is where patches stop applying. The message must name the ref the
// script fetched, not the pinned UPSTREAM_REF.
test("names a ref passed as an argument in the failure", { skip }, (t) => {
  const tmp = tempDir(t);
  const patches = join(tmp, "patches");
  mkdirSync(patches);
  writeFileSync(
    join(patches, "0000-bad.patch"),
    `--- a/${patchedFile}
+++ b/${patchedFile}
@@ -1,3 +1,3 @@
-this context can never match
+nor this
 neither this
 nor this one
`,
  );
  const pinned = readFileSync(join(root, "UPSTREAM_REF"), "utf8").trim();
  const ref = "refs/heads/master";
  assert.notEqual(ref, pinned);
  const r = run(join(tmp, "up"), { PATCHES_DIR: patches }, [ref]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /^patch failed: 0000-bad\.patch \(patch 1 of 1, upstream refs\/heads\/master\)$/m);
  assert.match(r.stderr, /^fix: .*rebase 0000-bad\.patch onto upstream refs\/heads\/master /m);
  assert.ok(!r.stderr.includes(pinned), "the message names the pinned UPSTREAM_REF");
});

test("removes dest when the fetch fails", { skip }, (t) => {
  const dest = join(tempDir(t), "up");
  const r = run(dest, {}, ["refs/heads/no-such-branch-for-fetch-upstream-test"]);
  assert.notEqual(r.status, 0);
  assert.equal(existsSync(dest), false, "half-fetched dest left behind");
});

test("leaves an empty dest it was given empty when it fails", { skip }, (t) => {
  const dest = tempDir(t);
  const r = run(dest, {}, ["refs/heads/no-such-branch-for-fetch-upstream-test"]);
  assert.notEqual(r.status, 0);
  assert.deepEqual(readdirSync(dest), []);
});

// Guards against the leak that filled a container's disk: 516 fetch-up-* dirs
// left in /tmp by earlier versions of these tests. Runs the failing-patch test
// in a child with TMPDIR pointed at a fresh dir and checks nothing remains.
test(
  "the failing-patch test leaves no fetch-up-* dir in TMPDIR",
  { skip: skip || (process.env.FETCH_UPSTREAM_CHILD === "1" ? "child run" : false) },
  (t) => {
    const fresh = mkdtempSync(join(tmpdir(), "fetch-up-leak-check-"));
    t.after(() => rmSync(fresh, { recursive: true, force: true }));
    // A child under node --test reports to its parent instead of stdout
    // unless NODE_TEST_CONTEXT is cleared.
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    const r = spawnSync(
      process.execPath,
      ["--test", "--test-name-pattern=fails cleanly when a patch does not apply", self],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...env, TMPDIR: fresh, FETCH_UPSTREAM_CHILD: "1" },
      },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /# pass 1\b/, r.stdout);
    const left = readdirSync(fresh).filter((n) => n.startsWith("fetch-up-"));
    assert.deepEqual(left, [], `left behind in TMPDIR: ${left.join(", ")}`);
  },
);
