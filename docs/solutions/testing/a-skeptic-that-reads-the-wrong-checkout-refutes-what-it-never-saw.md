---
title: A skeptic that reads the wrong checkout refutes a finding on files that are not in the lane's tree
area: testing
tags: [skeptic, lane-review, wrong-worktree, refuted, false-refutation, mutation-survivor, review-process]
seen:
  - 2026-11-08 – edit-service-token-scope, review round 2 (r2-integrity-1, refuted because `submitTokenEdit` was not in the main checkout)
  - 2026-12-19 – LC-104, patch 0068 (then numbered 0067), review round 2 (r2-tests-1, refuted because patch 0067 was not on HEAD of chore/lanes-retro-private-reads)
promoted_to: ["CLAUDE.md Gotchas"]
---

## Symptom

A skeptic returned `refuted: true` with a reason such as "the cited file does not exist on HEAD" or "the code is not in the base". The finding was about the lane's own diff. In LC-104 the finding said no test covers the `(try (delete! copy) (catch :default _ nil))` in `delete-node!`, and its evidence was a mutation that survived (39 tests, 0 failures with the catch removed). The skeptic ran `git` in `.claude/worktrees/lanes-retro` (branch `chore/lanes-retro-private-reads`, HEAD 4ceb97a), found no patch 0067 there, and dropped the finding.

## Cause

Lane subagents run with a worktree as their working directory, and it is not always the lane's branch. A skeptic that is given a file path and a line, not a sha and a worktree, reads whatever its cwd holds. Absence of the cited code then reads as "not in this diff". It is a statement about the wrong tree.

## Fix

None in the code. The finding stayed in the lane's open list and the owner decides it. Do not add such a refutation to *Known false positives*: it says nothing about the finding.

## How to catch it next time

- A refutation whose reason is "the file, line or patch does not exist" or "this diff touches only X" is a wrong-tree read until `git rev-parse HEAD` in the skeptic's cwd equals the lane's head sha. Re-run it against that sha before dropping the finding.
- Give skeptics the lane's worktree path and head sha, and have them print both first (see the retro proposal in the LC-104 lane).
- Count a refutation toward a false-positive rule only when the skeptic read the right tree.
