---
title: A required check that runs on the PR's merge ref can pass without the patches merged after the PR branched; require the branch up to date and build once per push
area: deploy
tags: [ci, ruleset, strict-required-status-checks, merge-ref, pull_request, push, fetch-upstream, patch-apply, default-token]
seen:
  - 2026-12-21 – LC-169 (PRs that added patches 0071 and 0072 first met each other untested on main)
promoted_to: []
---

## Symptom

Every push to `main` deploys, yet a PR that was green on its own head could merge into a `main` that had since gained other patches. Patches 0071 and 0072 first met untested. Separately, `ci` built upstream twice per push (a `push` run and a `pull_request` run), and a patch-apply failure printed the patch name on stderr and git's reason on stdout, with no position, ref or next step.

## Cause

A required check passes for the commit it ran on. A `pull_request` run tests a merge ref built when the PR was last updated, so it says nothing about a `main` that moved afterwards. The ruleset did not set `strict_required_status_checks_policy`, so GitHub never asked for a fresh run. Two related traps:

- A push made with the default `GITHUB_TOKEN` starts no workflow, which is why `bump-upstream` dispatches `ci` on its branch.
- A fork's PR gets no `push` run in this repository, so once `pull_request` is dropped it has no `check` and cannot merge without the admin bypass. The owner accepted that.

## Fix

`.github/rulesets/protect-main.json` sets strict required checks (no merge queue: queues are not offered on user-owned repositories, so revisit on a move to an organisation). `ci.yml` drops `pull_request` and keeps `push` on non-main branches, `workflow_dispatch` and `workflow_call`. `scripts/fetch-upstream.sh` now prints the patch name, `i of n`, the upstream ref, git's reason (indented) and a `fix:` line naming both remedies, all on stderr. README 1.8 gives the PUT re-apply and the read-back that must print `true`. Nothing is applied to GitHub by the lane, so strict is live only after the owner runs the PUT.

## How to catch it next time

- Ask what a green required check was run against, and whether a later merge can change that. For a deploy-on-merge repository, the check must run on the head that will merge.
- Count the workflow runs one push starts (`push` plus `pull_request` is two) before you add a trigger.
- A failure message built from several steps needs one fixture per step. A fixture that fails at the first step (`git apply --check`) never runs the capture of the second, and a test using only the pinned ref cannot tell the pinned ref from the fetched one.
- Test workflow, ruleset and README prose by mutating each rule once (`scripts/ci-workflow.test.mjs`), and assert the claim, not a keyword (`docs/solutions/testing/untested-rules-survive-mutation.md`).
- Updating the trigger list means rereading every comment that explains it, including in other workflows (the `bump-upstream.yml` comment still named `pull_request`).
