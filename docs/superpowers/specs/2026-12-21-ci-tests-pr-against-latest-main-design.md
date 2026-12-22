# CI tests each PR against the latest main: design

Date: 2026-12-21
Issue: LC-169 ("CI tests each PR against the latest main, and a patch-apply failure names the patch and the fix"). Areas: workflows, scripts, docs.
Branch: `feat/ci-tests-latest-main`, from `origin/main` at `2f05db8`. No patch, route, tool or D1 change.
Builds on: README §1.8 (the `Protect main` ruleset paragraph), `.github/rulesets/protect-main.json`, `docs/solutions/testing/a-test-that-skips-on-build-state-hides-a-red-gate.md` and `docs/solutions/testing/untested-rules-survive-mutation.md`.

## 1. Goal

What merges to `main` has been tested as the tree that lands on `main`. Every push to `main` deploys, so a PR that is green on its own head but was never tested with the patches merged after it branched must not be able to merge. Patches 0071 and 0072 were first gated together only after main was merged into PR 111 by hand, and the owner today checks by hand that main is an ancestor of a PR's head.

When a patch fails to apply, `scripts/fetch-upstream.sh` says which patch failed, why, and what to do about it.

Acceptance:

1. A PR whose branch is behind `main` cannot merge until it is up to date, and `check` has passed on that up-to-date head. Shown by the workflow config, the ruleset JSON and the README's instructions for applying it.
2. The choice between strict required checks, the merge ref and a merge queue is made and justified (§2.1).
3. The repository setting is documented exactly in README §1.8, next to the existing ruleset paragraph, with a command to re-apply it and a command to read it back. The lane applies nothing to GitHub. `infra/` has no OpenTofu GitHub provider and none is added.
4. On a patch that fails to apply, `fetch-upstream.sh` prints the patch's name, its position in the series, the upstream ref, git's own reason, and a `fix:` line naming both remedies (merge `origin/main`, or rebase the patch onto the upstream ref with the earlier patches applied).
5. `scripts/fetch-upstream.test.mjs` asserts that message and was seen to fail before the change.
6. The upstream build never runs twice for one push.
7. `scripts/check.sh` passes on HEAD, with every skipped check named.
8. Secrets handling, the `production` environment and `deploy.yml` are unchanged.

## 2. Context

Read on `2f05db8`:

- `.github/workflows/ci.yml` runs on `pull_request`, `push` (branches-ignore `main`), `workflow_dispatch` and `workflow_call`. `actions/checkout` has no ref override. Its concurrency group is `ci-${{ github.workflow }}-${{ github.ref }}-${{ inputs.upstream_ref }}`.
- On `pull_request`, checkout takes `refs/pull/N/merge`: the PR merged into `main` as `main` was when the event fired. It is not re-run when `main` moves, so its green goes stale.
- The `push` run's ref is `refs/heads/<branch>` and the `pull_request` run's ref is `refs/pull/N/merge`, so the two land in different concurrency groups and neither cancels the other. `gh run list --workflow ci` confirms it: every recent head sha on a branch with an open PR has both a `push` and a `pull_request` run (for example `fix/stamp-property-value-holder` at `09be6e2`, `chore/lanes-retro-delete-and-refs` at `2bc27e4`, `fix/out-of-scope-token-graph` at `8e42209`). Each runs the full upstream build (job timeout 45 minutes). The build already runs twice per push today.
- `.github/rulesets/protect-main.json` requires `check` (integration 15368, GitHub Actions) with `strict_required_status_checks_policy: false`. The live ruleset (`Protect main`, read with `gh api repos/{owner}/{repo}/rulesets/<id>`) matches: strict is `false`.
- The repository is public and owned by a user account, not an organisation.
- Bump PRs are opened with the default token, so their `pull_request` run waits for approval ("action required"). `bump-upstream.yml` runs `ci.yml` through `workflow_call` before opening the PR and then `gh workflow run ci.yml --ref "$BRANCH"`, whose `check` on the branch head is what satisfies the ruleset. That run tests the branch head, not the branch merged with `main`.
- `infra/` holds no `github` provider (grep for `provider "github"` and `integrations/github` finds nothing). The ruleset is a JSON file the owner imports.

### 2.1 The patch-apply message today (reproduced)

`fetch-upstream.sh` runs `git apply --check "$patch" 2>&1`, so git's reason goes to stdout, and then prints `patch failed: <name>` to stderr. Reproduced on `2f05db8` with `PATCHES_DIR` holding the real `0001-*.patch` and the test's `0002-bad.patch` (a hunk whose context can never match):

```
exit 1
--stdout
applied 0001-pat-gate-allow-authenticated-users.patch
error: patch failed: deps/db-sync/src/logseq/db_sync/worker/handler/personal_access_token.cljs:1
error: deps/db-sync/src/logseq/db_sync/worker/handler/personal_access_token.cljs: patch does not apply
--stderr
patch failed: 0002-bad.patch
```

So the name and the reason are on different streams, the message says nothing about where in the series the patch sits or which upstream ref it was applied to, and it gives no next step.

## 3. Design

### 3.1 The pick: strict required checks, no merge queue

Turn on `strict_required_status_checks_policy` in the existing ruleset. GitHub then refuses the merge until the PR's head contains the current tip of `main`, and the required `check` must have passed on that head. Because the head contains `main`, the tested tree is the tree that lands on `main` and deploys, whether the PR is merged, squashed or rebased.

Why this one:

| Option | Tests the shipped tree? | Extra builds | Fits this repo |
|---|---|---|---|
| Merge ref alone (`pull_request` default, today) | Only until `main` moves; then the green is stale and still counts | One per push, on top of the push run | Already in place, and it is what let 0071 and 0072 meet untested. Bump PRs never get a merge-ref run. |
| Merge queue | Yes | One `merge_group` build per merge, plus a new trigger | GitHub offers merge queues only on organisation-owned repositories (public, or private on Enterprise Cloud). This repository belongs to a user account. More config and more minutes for one owner merging one PR at a time. |
| Strict required checks | Yes | One build when the owner updates a behind branch, which replaces the stale run | Works on GitHub Free for a public repository, needs no new trigger, and is one boolean in a file that already exists. |

Strict is the least ceremony for a single owner.

Updating a behind branch: the **Update branch** button on the PR, or `git fetch origin && git merge origin/main` and push. Both push as the owner, so the `push` run starts by itself and supplies `check` on the new head. A bump PR works the same way: if `main` moves before it merges, strict blocks it, the owner presses Update branch, and the push run builds with the `UPSTREAM_REF` the bump commit changed.

### 3.2 One build per push

Once strict makes the head contain `main`, the `pull_request` merge-ref run tests the same tree as the `push` run on that head. Remove the `pull_request:` trigger from `ci.yml`. Keep `push` (branches-ignore `main`), `workflow_dispatch` (the bump path) and `workflow_call` (bump-upstream's own `check` job). The required context is still `check` from GitHub Actions on the head sha, the way the bump dispatch already supplies it.

This halves CI minutes for a PR branch and meets acceptance 6. Side effects:

- Bump PRs no longer show an "action required" `pull_request` run, so that README sentence goes.
- A PR from a fork gets no `check` and so cannot merge. For a one-owner repository this is acceptable; the README says so.
- The concurrency group still keys on `github.ref`, so a `workflow_dispatch` and a `push` on the same branch share a group and the later cancels the earlier. That is today's behaviour, unchanged.

### 3.3 No ancestor check in CI

A CI step that checks `main` is an ancestor of the head would need a deeper fetch on every run and would only repeat what the ruleset enforces. Instead the README gives the owner a read-back command that must print `true`. That is the guard against a JSON edit that was never re-applied.

### 3.4 `fetch-upstream.sh`

The apply loop counts the patches up front and numbers each one (`i of n`). It captures `git apply --check` stderr into a variable instead of sending it to stdout. On failure it prints to stderr:

```
patch failed: <name> (patch i of n, upstream <ref>)
  <git apply reason, each line indented>
fix: if main has moved since this branch was cut, merge it (git fetch origin && git merge origin/main) and run again; if the upstream ref or an earlier patch changed, rebase <name> onto upstream <ref> with the patches before it applied, then regenerate it.
```

The first line keeps the `patch failed: <name>` prefix, so anything matching it today still matches. Cleanup and `exit 1` are unchanged. CI calls the same script, so the message is the same locally and in the Actions log. The second `git apply` (the real apply after a passing `--check`) gets the same treatment, since it can fail too.

### 3.5 Docs

README §1.8, the ruleset paragraph:

- Say the ruleset also requires the branch to be up to date with `main` before merging, and why: every push to `main` deploys, and a stale green once let patches 0071 and 0072 meet untested.
- Remove the "action required" sentence, and say CI runs on pushes to branches (not on `pull_request`), so a fork's PR gets no `check`.
- Re-applying an existing ruleset after the JSON changes (first-time import keeps the POST):

  ```bash
  id=$(gh api 'repos/{owner}/{repo}/rulesets' --jq '.[]|select(.name=="Protect main").id')
  gh api -X PUT "repos/{owner}/{repo}/rulesets/$id" --input .github/rulesets/protect-main.json
  ```

- Read-back, which must print `true`:

  ```bash
  gh api "repos/{owner}/{repo}/rulesets/$id" \
    --jq '.rules[]|select(.type=="required_status_checks").parameters.strict_required_status_checks_policy'
  ```

- How to update a behind PR (Update branch, or merge `origin/main`), and that an admin bypass skips the up-to-date guarantee.
- What a patch-apply failure from `fetch-upstream.sh` means and what to do (the two remedies of §3.4).

A `docs/solutions` entry in the compound step: a merge-ref green goes stale when `main` moves, and strict checks close it.

## 4. Tool contract

No MCP tool is added or changed. `tools-manifest.json`, `connector_help` and README §11.8 are unchanged. Logseq skill note: none.

Script contract: `scripts/fetch-upstream.sh <dest> [ref]` keeps its arguments, exit codes (1 on a patch failure) and cleanup. On a patch failure, stderr carries the `patch failed: <name> (patch i of n, upstream <ref>)` line, git's reason, and the `fix:` line. Stdout still carries `applied <name>` for each patch that applied.

Repository contract: `check` is still the single required context, now with strict on. `ci` runs on push to non-`main` branches, `workflow_dispatch` and `workflow_call`, and no longer on `pull_request`.

## 5. Cost on the Free plan

No Cloudflare cost: no Worker requests, D1 rows, neurons or Vectorize dimensions, and nothing on the deploy path changes.

CI minutes go down. Today each push to a branch with an open PR builds upstream twice (push plus `pull_request`, in separate concurrency groups). After the change it builds once. Strict adds one build only when `main` has moved and the owner updates the branch, and that build is the one that tests what ships. The bump workflow keeps its `workflow_call` build and its dispatch run.

## 6. Safety

- The JSON change does nothing until the owner re-applies the ruleset. Until then the behaviour is today's, with one build per push instead of two, so no worse. The PR says plainly that the setting is not live until applied, and gives the read-back.
- Dropping `pull_request` before strict is live does not loosen anything: the stale merge-ref green it gave is exactly what strict replaces, and the push run still supplies `check` on the head.
- A PR whose head was pushed by `GITHUB_TOKEN` without a dispatch gets no `check` and cannot merge. Only the bump workflow does that, and it already dispatches.
- The bypass actor (repository admin, bypass mode pull request) can still merge a behind PR. That is the owner's call; the README names the cost.
- On a busy `main` every open PR must update and rebuild (up to 45 minutes) before merging. With one owner merging one lane at a time this is rare, and it is the price of testing the combination that ships.
- No secret, environment, deploy step or other ruleset rule changes.

## 7. Testing

1. **Fetch-upstream regression, test first.** Extend "fails cleanly when a patch does not apply" in `scripts/fetch-upstream.test.mjs`:
   - It still asserts `patch failed: 0002-bad.patch`, exit 1 and that `dest` is gone.
   - New: stderr matches `patch <k> of <n>`, where `k` and `n` are worked out in the test from the sorted patch directory it built (not hard-coded, since the real series grows).
   - New: stderr carries git's own reason (`/patch does not apply/`). Today that reason is on stdout (§2.1), so this assertion fails before the change.
   - New: stderr matches `/fix: .*git merge origin\/main/` and `/rebase 0002-bad\.patch onto upstream/`.

   Run it online on the unchanged script and quote the `AssertionError` in the PR. The leak-check child test must keep passing. These tests skip under `OFFLINE=1` and `check.sh` names them in its WARNING line, so the seen-to-fail run and the final run must be online, and the verification section says so.
2. **New `scripts/ci-workflow.test.mjs`**, text level in the style of `deploy-workflow.test.mjs` and `bump-upstream-workflow.test.mjs` (no YAML dependency). It asserts:
   - `ci.yml`'s `on:` block has no `pull_request` key, has `push` with `branches-ignore` `main`, and keeps `workflow_dispatch` and `workflow_call`.
   - `protect-main.json` parses, its `required_status_checks` rule has `strict_required_status_checks_policy === true`, and it still requires context `check` with `integration_id` 15368.
   - README §1.8 contains the PUT re-apply command and the strict read-back.

   Mutate each rule once (strict back to `false`; `pull_request:` added back; the read-back removed from the README) and see the test go red, per `untested-rules-survive-mutation.md`.
3. `scripts/check.sh` on HEAD (no `--upstream`, since `patches/` is unchanged). The verification section names the commit and quotes its skipped-check and WARNING lines.
4. End to end: the PR's own push run is the proof that `check` still reports without `pull_request`. No live GitHub setting is changed by the lane.

## 8. Rollout and verification

1. Merge the PR. Its push run supplies `check` (strict is still off, so merging needs no update).
2. The owner re-applies the ruleset with the PUT in README §1.8 and runs the read-back; it must print `true`.
3. The next PR that is behind `main` shows "This branch is out-of-date with the base branch" and cannot merge until updated. The owner presses Update branch, the push run goes green, and the PR merges.
4. `gh run list --workflow ci` shows one run per pushed sha, with event `push` (or `workflow_dispatch` on bump branches), and no `pull_request` runs.

Rollback: set strict back to `false` and re-apply, and restore the `pull_request:` trigger. Nothing stored changes.

## 9. Out of scope

- A merge queue, or moving the repository to an organisation to get one.
- Managing the ruleset with OpenTofu (adding the `integrations/github` provider to `infra/`).
- An ancestor check step in CI.
- CI for fork PRs.
- Changing the concurrency group, `deploy.yml`, `backup.yml`, secrets or the `production` environment.
- Changing how `bump-upstream.yml` opens PRs (a PAT or GitHub App token so its PR events trigger workflows).
- Changing `check.sh`'s patch-number clash warning.

## 10. Open questions for the owner

1. Are you happy for fork PRs to get no CI (and so be unable to merge without a bypass)? The alternative is keeping `pull_request` with a `if: github.event.pull_request.head.repo.fork` guard on the job, which keeps the double build for no one today.
2. Will you apply the strict setting yourself with the README's PUT once the PR merges, or would you rather the lane hand you the exact command in the PR body only?
3. Should an admin bypass of a behind PR be allowed at all? Removing the bypass actor would make strict absolute, but it also removes your escape hatch when CI itself is broken.
4. Is a CI ancestor check (§3.3) wanted as belt and braces in addition to the ruleset, at the cost of a deeper fetch per run?
5. Merge queues are not offered on user-owned repositories (from GitHub's documentation; not tested against this repository). If you ever move it to an organisation, do you want this revisited?

### Owner's answers (2026-12-21)

The owner approved this spec with these answers:

1. Fork PRs getting no CI is fine. Drop the `pull_request` trigger.
2. The PR body gives the exact PUT command. It is run only on the owner's say-so, after merge; the lane applies nothing to GitHub.
3. Keep the admin bypass as an escape hatch for when CI itself is broken.
4. No CI ancestor check (§3.3): the strict ruleset is enough.
5. Revisit merge queues if the repository moves to an organisation.

## As built

The result follows the design, with these differences and additions.

- **`fetch-upstream.sh`.** The patch list is held in an array, with a guard so an empty `patches/` directory still works under `set -u`. The real apply is captured the same way as the `--check`, as §3.4 intended, so either step's reason reaches stderr. Stdout still carries only the `applied <name>` lines.
- **`ci.yml`.** The `pull_request:` trigger is removed and the comment above `on:` now explains why (one build per push, no fork check, bump dispatch). The old comment about default-token PRs went with it. Nothing else in the file changed.
- **README §1.8.** Besides the points in §3.5, the bump sentence now says a push made with the default token starts no workflow, which is why the bump workflow dispatches `ci`. The section also says an admin bypass merges without the up-to-date guarantee, and that the first-time POST stays while a later change uses the PUT (a second POST would create a duplicate).
- **`scripts/ci-workflow.test.mjs`.** It reads README §1.8 from the `### 1.8` heading to the next heading and checks the strict explanation, the Update branch instructions, the PUT, the read-back that must print `true` and the `patch failed:` paragraph, as well as the `ci.yml` triggers and the ruleset JSON. Eight one-line mutations were each seen red.
- **Not done in this stage.** The `docs/solutions` entry (§3.5) is written in the compound step. Nothing is applied to GitHub, so strict is not live until the owner runs the PUT and the read-back prints `true`.
- **Contract.** No tool, `connector_help`, manifest or §11.8 change, as designed. Logseq skill note: none.
