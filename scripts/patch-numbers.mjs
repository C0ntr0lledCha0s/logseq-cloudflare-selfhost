#!/usr/bin/env node
// Usage: patch-numbers.mjs   (run from the repository root)
// Parallel lanes number their patches independently, so two branches can both add 0067, and the
// clash only shows at merge (LC-116 took 0069 because 0067 and 0068 were on another branch). This
// compares the patches this branch adds (files in patches/ that origin/main doesn't have) with
// origin/main and with every other fetched origin branch not yet merged into it, and prints a
// WARNING line for:
//   - a number origin/main or another branch already uses for a different patch file,
//   - a number used twice on this branch,
//   - a number that skips ones nothing uses (not main, this branch or any fetched branch).
// It reads the remote-tracking refs as last fetched and never touches the network, so it works
// offline: `git fetch origin` first for a current picture. It exits 0 (warnings don't fail the
// gate), or 3 with a last line "skip: <reason>" when origin/main isn't fetched.
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

const PATCH = /^(\d{4})-.+\.patch$/;
const num = f => (PATCH.exec(f) || [])[1];

// local, main: patch file names; branches: {ref: [patch file names]}. Returns warning texts.
export function comparePatchNumbers({ local, main, branches }) {
  const warnings = [];
  const onMain = new Set(main);
  const mainByNum = new Map(main.filter(num).map(f => [num(f), f]));
  const added = local.filter(f => num(f) && !onMain.has(f)).sort();
  const localSet = new Set(local);
  const used = new Set([...main, ...local].map(num).filter(Boolean));
  const others = Object.entries(branches).map(([ref, files]) => {
    const own = files.filter(f => num(f) && !onMain.has(f));
    for (const f of own) used.add(num(f));
    return { ref, own };
  });

  const byNum = new Map();
  for (const f of added) byNum.set(num(f), [...(byNum.get(num(f)) || []), f]);
  for (const [n, files] of byNum) {
    if (files.length > 1) warnings.push(`patch number ${n} is used twice on this branch: ${files.join(", ")}`);
  }

  const mainMax = Math.max(0, ...[...mainByNum.keys()].map(Number));
  for (const f of added) {
    const n = num(f);
    const mainFile = mainByNum.get(n);
    if (mainFile) warnings.push(`${f}: number ${n} is already used on origin/main by ${mainFile}; renumber after merging main`);
    for (const { ref, own } of others) {
      for (const g of own) {
        if (num(g) === n && g !== f && !localSet.has(g)) warnings.push(`${f}: number ${n} is also used on ${ref} by ${g}; one of them must renumber`);
      }
    }
    const skipped = [];
    for (let k = mainMax + 1; k < Number(n); k++) {
      const key = String(k).padStart(4, "0");
      if (!used.has(key)) skipped.push(key);
    }
    if (skipped.length) warnings.push(`${f} skips ${skipped.join(", ")}: no patch on origin/main, this branch or any fetched branch uses ${skipped.length > 1 ? "them" : "it"}`);
  }
  return warnings;
}

function git(...args) {
  const r = spawnSync("git", args, { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

const patchesAt = ref => (git("ls-tree", "--name-only", `${ref}:patches`) || "").split("\n").map(s => basename(s)).filter(num);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const skip = reason => {
    console.log(`skip: ${reason}`);
    process.exit(3);
  };
  if (git("rev-parse", "--is-inside-work-tree") !== "true") skip("not a git checkout");
  if (!git("rev-parse", "--verify", "-q", "refs/remotes/origin/main")) skip("origin/main not fetched (offline or no origin remote): git fetch origin");
  let local = [];
  try {
    local = readdirSync("patches").filter(num);
  } catch {}
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  const refs = (git("for-each-ref", "--format=%(refname:short)", "refs/remotes/origin") || "")
    .split("\n")
    .filter(r => r && r !== "origin/main" && r !== "origin/HEAD" && r !== "origin" && r !== `origin/${branch}`)
    // A branch already merged into main adds nothing main doesn't have.
    .filter(r => spawnSync("git", ["merge-base", "--is-ancestor", r, "origin/main"]).status !== 0);
  const branches = Object.fromEntries(refs.map(r => [r, patchesAt(r)]));
  const warnings = comparePatchNumbers({ local, main: patchesAt("origin/main"), branches });
  for (const w of warnings) console.log(`WARNING  ${w}`);
  console.log(`patch numbers: checked against origin/main and ${refs.length} other fetched branch${refs.length === 1 ? "" : "es"} (as last fetched)`);
}
