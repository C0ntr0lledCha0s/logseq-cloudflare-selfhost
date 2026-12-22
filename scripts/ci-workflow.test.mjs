import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ciPath = join(root, ".github", "workflows", "ci.yml");
const rulesetPath = join(root, ".github", "rulesets", "protect-main.json");

/** The lines of ci.yml's `on:` block, from `on:` up to the next top-level key. */
function onBlock(text = readFileSync(ciPath, "utf8")) {
  const lines = text.split("\n");
  const start = lines.indexOf("on:");
  assert.notEqual(start, -1, "ci.yml has no top-level on: key");
  let end = start + 1;
  while (end < lines.length && !/^[A-Za-z_]/.test(lines[end])) end += 1;
  return lines.slice(start + 1, end);
}

/** The event keys directly under `on:` (two-space indent), ignoring comments. */
function events(block) {
  return block.filter((l) => /^ {2}[a-z_]+:/.test(l)).map((l) => l.trim().replace(/:.*$/, ""));
}

/** The lines nested under event `name` in the on: block. */
function eventBody(block, name) {
  const at = block.findIndex((l) => l.startsWith(`  ${name}:`));
  assert.notEqual(at, -1, `on: has no ${name}`);
  const body = [];
  for (const line of block.slice(at + 1)) {
    if (/^ {2}\S/.test(line) && !line.trimStart().startsWith("#")) break;
    body.push(line);
  }
  return body;
}

test("ci.yml runs on push to branches other than main, not on pull_request", () => {
  const block = onBlock();
  const keys = events(block);
  assert.ok(!keys.includes("pull_request"), `on: still has pull_request (events: ${keys.join(", ")})`);
  assert.ok(!keys.includes("pull_request_target"), "on: has pull_request_target");
  assert.ok(keys.includes("push"), "on: has no push");
  const push = eventBody(block, "push").map((l) => l.trim());
  const ignore = push.indexOf("branches-ignore:");
  assert.notEqual(ignore, -1, "push has no branches-ignore");
  assert.equal(push[ignore + 1], "- main", "push branches-ignore does not list main");
  assert.ok(!push.includes("branches:"), "push also has a branches filter");
});

test("ci.yml keeps workflow_dispatch and workflow_call with its upstream_ref input", () => {
  const block = onBlock();
  const keys = events(block);
  assert.deepEqual(keys, ["push", "workflow_dispatch", "workflow_call"]);
  const call = eventBody(block, "workflow_call").map((l) => l.trim());
  assert.ok(call.includes("inputs:"), "workflow_call has no inputs");
  assert.ok(call.includes("upstream_ref:"), "workflow_call has no upstream_ref input");
  assert.ok(call.includes("type: string"), "upstream_ref is not a string");
});

test("the on: block parser reads a pull_request trigger and a missing dispatch", () => {
  const withPr = "name: ci\n\non:\n  pull_request:\n  push:\n    branches-ignore:\n      - main\n\npermissions:\n";
  assert.deepEqual(events(onBlock(withPr)), ["pull_request", "push"]);
  const noDispatch = "on:\n  push:\n    branches-ignore:\n      - main\n  workflow_call:\njobs:\n";
  assert.deepEqual(events(onBlock(noDispatch)), ["push", "workflow_call"]);
});

test("protect-main.json requires check, up to date with main, and keeps the other rules", () => {
  const ruleset = JSON.parse(readFileSync(rulesetPath, "utf8"));
  assert.equal(ruleset.enforcement, "active");
  assert.deepEqual(ruleset.conditions.ref_name.include, ["~DEFAULT_BRANCH"]);
  const types = ruleset.rules.map((r) => r.type);
  for (const type of ["deletion", "non_fast_forward", "pull_request", "required_status_checks"]) {
    assert.ok(types.includes(type), `rule ${type} missing`);
  }
  const checks = ruleset.rules.find((r) => r.type === "required_status_checks").parameters;
  assert.equal(checks.strict_required_status_checks_policy, true, "strict_required_status_checks_policy is not true");
  assert.deepEqual(checks.required_status_checks, [{ context: "check", integration_id: 15368 }]);
  assert.deepEqual(ruleset.bypass_actors, [
    { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "pull_request" },
  ]);
});

const readmePath = join(root, "README.md");

/** README section 1.8, from its `### 1.8` heading up to the next `### ` heading. */
function section18(text = readFileSync(readmePath, "utf8")) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.startsWith("### 1.8"));
  assert.notEqual(start, -1, "README has no ### 1.8 heading");
  let end = start + 1;
  while (end < lines.length && !lines[end].startsWith("### ") && !lines[end].startsWith("## ")) end += 1;
  return lines.slice(start, end).join("\n");
}

test("README 1.8 keeps the first-time POST and re-applies the ruleset with an id lookup and a PUT", () => {
  const s = section18();
  assert.ok(
    s.includes("gh api -X POST 'repos/{owner}/{repo}/rulesets' --input .github/rulesets/protect-main.json"),
    "1.8 lost the first-time POST",
  );
  assert.ok(
    s.includes(`id=$(gh api 'repos/{owner}/{repo}/rulesets' --jq '.[]|select(.name=="Protect main").id')`),
    "1.8 has no ruleset id lookup",
  );
  assert.ok(
    s.includes('gh api -X PUT "repos/{owner}/{repo}/rulesets/$id" --input .github/rulesets/protect-main.json'),
    "1.8 has no PUT re-apply",
  );
});

test("README 1.8 reads strict_required_status_checks_policy back and says it must print true", () => {
  const s = section18();
  assert.ok(s.includes('gh api "repos/{owner}/{repo}/rulesets/$id"'), "1.8 has no ruleset read-back call");
  assert.ok(
    s.includes(`--jq '.rules[]|select(.type=="required_status_checks").parameters.strict_required_status_checks_policy'`),
    "1.8's read-back does not select strict_required_status_checks_policy",
  );
  assert.match(s, /must print `true`/, "1.8 does not say the read-back must print true");
});

test("README 1.8 requires PRs up to date with main, explains CI on pushes, and drops 'action required'", () => {
  const s = section18();
  assert.ok(!/action required/i.test(s), "1.8 still mentions 'action required'");
  assert.match(s, /up to date with `main`/, "1.8 does not say the branch must be up to date with main");
  assert.match(s, /every push to `main` deploys/i, "1.8 does not say why (every push to main deploys)");
  assert.match(s, /pull request from a fork gets no `check` and cannot merge/, "1.8 does not say a fork's PR gets no check and cannot merge");
  assert.match(s, /\*\*Update branch\*\*/, "1.8 does not name the Update branch button");
  assert.ok(s.includes("git fetch origin && git merge origin/main"), "1.8 does not give the merge to update a PR");
  assert.match(s, /bypass/i, "1.8 does not name the admin bypass");
});

test("README 1.8 explains a fetch-upstream patch failure and both remedies", () => {
  const s = section18();
  assert.ok(s.includes("patch failed:"), "1.8 does not quote the patch failed: message");
  assert.ok(s.includes("fetch-upstream.sh"), "1.8 does not name fetch-upstream.sh");
  assert.ok(s.includes("git merge origin/main"), "1.8 does not name the merge remedy");
  assert.match(s, /rebase the patch onto the upstream ref/i, "1.8 does not name the rebase remedy");
});

test("the 1.8 reader stops at the next heading", () => {
  const text = "# R\n### 1.7 a\nx\n### 1.8 b\nPUT here\n### 1.9 c\nmust print `true`\n";
  const s = section18(text);
  assert.ok(s.includes("PUT here"));
  assert.ok(!s.includes("must print"), "the reader ran past the next ### heading");
  assert.ok(!section18("### 1.8 b\nin\n## 2. Next\nout\n").includes("out"), "the reader ran past the next ## heading");
});
