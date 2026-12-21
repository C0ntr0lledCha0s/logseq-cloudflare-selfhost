# Plan: CI tests each PR against the latest main (LC-169)

Spec: `docs/superpowers/specs/2026-12-21-ci-tests-pr-against-latest-main-design.md`. Branch `feat/ci-tests-latest-main`. One commit per stage, each test-first and gated by `scripts/check.sh` (no `--upstream`: `patches/` doesn't change). No patch, route, tool, D1 or secret change, and nothing is applied to GitHub.

Before stage 1: `origin/main` is two commits ahead of the spec's base (`45b0120`: README §11 semantic cost line, `config/settings.json`, `scripts/render-connector-wrangler.test.mjs`). Neither touches `ci.yml`, `protect-main.json`, README §1.8 or `fetch-upstream.sh`, so the plan stands as written. The lane merges `origin/main` at closeout, before the PR.

The `fetch-upstream.sh` tests skip under `OFFLINE=1`, and `check.sh` names them in its WARNING line. Stage 1's seen-to-fail run and every gate after it must be online, and the stage report says so.

## Stage 1: the patch-apply message names the patch, its place and the fix

Files: `scripts/fetch-upstream.test.mjs`, `scripts/fetch-upstream.sh`.

1. Test first. Extend "fails cleanly when a patch does not apply":
   - keep `status === 1`, `/patch failed: 0002-bad\.patch/` on stderr and `dest` removed;
   - work out `k` and `n` from the sorted `*.patch` names in the test's own patch directory (not hard-coded: the real series grows, and `0002-bad.patch` sorts among the real 0002s), and assert stderr matches `patch ${k} of ${n}`;
   - stderr matches `upstream <ref>`, with the ref read from `UPSTREAM_REF`;
   - stderr carries git's reason, `/patch does not apply/` (today it is on stdout, spec §2.1), indented;
   - stderr matches `/fix: .*git merge origin\/main/` and `/rebase 0002-bad\.patch onto upstream/`;
   - stdout still carries `applied <name>` for each patch before the bad one, and nothing from git.
2. Run it online on the unchanged script and keep the `AssertionError` text for the PR.
3. In `fetch-upstream.sh`: collect the patches into an array first (`n`), loop with an index, capture `git apply --check` stderr (and the real `git apply`'s, which can fail too) into a variable instead of stdout, and on failure print to stderr the three parts of spec §3.4: `patch failed: <name> (patch i of n, upstream <ref>)`, git's reason with each line indented two spaces, and the `fix:` line naming both remedies. Cleanup and `exit 1` stay as they are; arguments and exit codes don't change.
4. The leak-check child test ("the failing-patch test leaves no fetch-up-* dir in TMPDIR") must still pass, as must the other fetch-upstream tests.
5. Gate, commit `fix(deploy): a patch-apply failure names the patch, its place and the fix`.

## Stage 2: strict required checks and one build per push

Files: `scripts/ci-workflow.test.mjs` (new), `.github/workflows/ci.yml`, `.github/rulesets/protect-main.json`.

1. Test first, text level in the style of `deploy-workflow.test.mjs` and `bump-upstream-workflow.test.mjs` (no YAML dependency). `npm test`'s glob (`scripts/*.test.mjs`) picks it up. It asserts:
   - `ci.yml`'s `on:` block (from `on:` to the next top-level key) has no `pull_request` key, has `push` with `branches-ignore` listing `main`, and keeps `workflow_dispatch` and `workflow_call` (with its `upstream_ref` input);
   - `protect-main.json` parses; its `required_status_checks` rule has `strict_required_status_checks_policy === true` and still requires exactly context `check` with `integration_id` 15368; the `deletion`, `non_fast_forward` and `pull_request` rules and the admin bypass actor are still there.
2. See it fail on the current files (strict is `false`, `pull_request:` is present) and keep the failure text.
3. Remove `pull_request:` from `ci.yml` and rewrite the comment above `workflow_dispatch` to say CI runs on pushes to branches (not `pull_request`), so a fork PR gets no `check`, and the bump workflow dispatches `ci` because a push made with the default token starts no workflow. Set `strict_required_status_checks_policy` to `true`. Nothing else in either file changes (concurrency, jobs, other rules).
4. Mutation check (`docs/solutions/testing/untested-rules-survive-mutation.md`): put `pull_request:` back, set strict to `false`, drop `workflow_dispatch`, change the context name; one at a time, see red each time, restore.
5. Gate, commit `chore(deploy): require PRs up to date with main and build once per push`.

## Stage 3: README §1.8 documents the ruleset, the re-apply and the read-back

Files: `README.md` (§1.8, and the troubleshooting table if a row fits), `scripts/ci-workflow.test.mjs`.

1. Test first. Add to `ci-workflow.test.mjs`, reading README §1.8 (from `### 1.8` to the next `### `):
   - it contains the `id=$(gh api 'repos/{owner}/{repo}/rulesets' --jq ...` lookup and `gh api -X PUT "repos/{owner}/{repo}/rulesets/$id" --input .github/rulesets/protect-main.json`;
   - it contains the read-back with `strict_required_status_checks_policy` and says it must print `true`;
   - it says the branch must be up to date with `main`, and no longer says "action required";
   - it names `fetch-upstream.sh`'s `fix:` remedies (`git merge origin/main`, and rebasing the patch onto the upstream ref).
2. See it fail on the current README, keep the failure text.
3. Edit the ruleset paragraph per spec §3.5: up to date with `main` before merging and why (every push to `main` deploys; a stale green let patches 0071 and 0072 meet untested); CI runs on branch pushes, so a fork PR gets no `check`; the bump workflow's dispatch still supplies `check`; how to update a behind PR (**Update branch**, or `git fetch origin && git merge origin/main` and push); the admin bypass skips the guarantee. Keep the first-time POST and add the PUT re-apply and the read-back. Add a short paragraph (or a troubleshooting row) on a `patch failed: … (patch i of n, upstream …)` message and its two remedies. UK/NZ English, `{owner}/{repo}` placeholders only.
4. Mutation check: remove the read-back, remove the PUT; see red, restore.
5. Gate, commit `docs(deploy): README 1.8 re-applies the strict ruleset and reads it back`.

## After the stages

The `docs/solutions` entry (a merge-ref green goes stale when `main` moves, and strict checks close it) belongs to the compound step. The PR body gives the PUT and the read-back, says the setting is not live until the owner applies it, and states there is no tool-contract change (`tools-manifest.json`, `connector_help`, README §11.8 unchanged; Logseq skill note: none). `deploy.yml`, secrets and the `production` environment stay unchanged; the review checks `git diff origin/main -- .github/workflows/deploy.yml` is empty.
