import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { comparePatchNumbers } from "./patch-numbers.mjs";

const script = join(resolve(dirname(fileURLToPath(import.meta.url))), "patch-numbers.mjs");

test("warns when a new patch takes a number another branch or main already uses", () => {
  const warnings = comparePatchNumbers({
    local: ["0066-a.patch", "0067-mine.patch"],
    main: ["0066-a.patch"],
    branches: { "origin/fix/delete-guards": ["0066-a.patch", "0067-theirs.patch"] },
  });
  assert.equal(warnings.length, 1, warnings.join("\n"));
  assert.match(warnings[0], /0067-mine\.patch.*0067.*origin\/fix\/delete-guards.*0067-theirs\.patch/);

  const onMain = comparePatchNumbers({ local: ["0066-mine.patch"], main: ["0066-merged.patch"], branches: {} });
  assert.equal(onMain.length, 1);
  assert.match(onMain[0], /0066-mine\.patch.*origin\/main.*0066-merged\.patch/);
});

test("warns when a new patch skips a number nothing uses, but not one another branch holds", () => {
  const gap = comparePatchNumbers({ local: ["0066-a.patch", "0069-mine.patch"], main: ["0066-a.patch"], branches: {} });
  assert.equal(gap.length, 1, gap.join("\n"));
  assert.match(gap[0], /0069-mine\.patch skips 0067, 0068/);

  // LC-116: 0067 and 0068 were on fix/delete-guards-and-stamps, so 0069 was the right pick.
  const held = comparePatchNumbers({
    local: ["0066-a.patch", "0069-mine.patch"],
    main: ["0066-a.patch"],
    branches: { "origin/fix/delete-guards-and-stamps": ["0066-a.patch", "0067-x.patch", "0068-y.patch"] },
  });
  assert.deepEqual(held, []);
});

test("is quiet for a branch's own patches, a shared patch, and a clean next number", () => {
  assert.deepEqual(
    comparePatchNumbers({
      local: ["0066-a.patch", "0067-mine.patch"],
      main: ["0066-a.patch"],
      // The same file on another branch is the same patch (one branch was cut from the other).
      branches: { "origin/feat/based-on-mine": ["0066-a.patch", "0067-mine.patch", "0068-more.patch"] },
    }),
    [],
  );
});

test("warns on two patches with one number on this branch", () => {
  const w = comparePatchNumbers({ local: ["0067-a.patch", "0067-b.patch"], main: ["0066-x.patch"], branches: {} });
  assert.equal(w.length, 1, w.join("\n"));
  assert.match(w[0], /0067.*0067-a\.patch.*0067-b\.patch/);
});

function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function commitPatches(cwd, files, message) {
  for (const f of files) {
    mkdirSync(join(cwd, "patches"), { recursive: true });
    writeFileSync(join(cwd, "patches", f), `${f}\n`);
  }
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", message);
}

test("CLI reads origin/main and other fetched branches, skipping merged ones and this branch's own", () => {
  const dir = mkdtempSync(join(tmpdir(), "patch-numbers-"));
  try {
    const origin = join(dir, "origin");
    mkdirSync(origin);
    git(origin, "init", "-q", "-b", "main");
    commitPatches(origin, ["0066-a.patch"], "main");
    git(origin, "checkout", "-qb", "fix/theirs");
    commitPatches(origin, ["0067-theirs.patch"], "theirs");
    git(origin, "checkout", "-q", "main");
    git(origin, "checkout", "-qb", "fix/merged");
    git(origin, "checkout", "-q", "main");
    const clone = join(dir, "clone");
    git(dir, "clone", "-q", origin, clone);
    git(clone, "checkout", "-qb", "fix/mine");
    commitPatches(clone, ["0067-mine.patch"], "mine");
    git(clone, "push", "-q", "origin", "fix/mine");
    git(clone, "fetch", "-q", "origin");

    const r = spawnSync("node", [script], { cwd: clone, encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const warnings = r.stdout.split("\n").filter(l => l.startsWith("WARNING"));
    assert.equal(warnings.length, 1, r.stdout);
    assert.match(warnings[0], /0067-mine\.patch.*origin\/fix\/theirs.*0067-theirs\.patch/);
    assert.match(r.stdout, /checked against origin\/main and 1 other fetched branch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI exits 3 with a named reason when there are no fetched origin refs (offline)", () => {
  const dir = mkdtempSync(join(tmpdir(), "patch-numbers-"));
  try {
    git(dir, "init", "-q", "-b", "fix/x");
    commitPatches(dir, ["0001-a.patch"], "x");
    const r = spawnSync("node", [script], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 3, r.stdout + r.stderr);
    assert.match(r.stdout.trim().split("\n").pop(), /^skip: origin\/main not fetched/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
