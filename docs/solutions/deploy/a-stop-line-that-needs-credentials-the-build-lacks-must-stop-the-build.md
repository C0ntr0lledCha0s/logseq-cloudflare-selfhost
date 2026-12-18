---
title: A measured stop line that the build environment cannot measure was passed by building on, so only a commit-message promise stood between the branch and an irreversible deploy
area: deploy
tags: [stop-line, precondition, migration, reset, step-0, d1-credentials, merge-deploys, gate]
seen:
  - 2026-12-18 – section-level semantic embeddings (review r1-correctness-3)
promoted_to: []
---

## Symptom

Plan step 0 (`scripts/measure-sections.mjs`, stop if the section count is over 6,500) exited 2 because the build environment had no D1 credentials. The plan said to stop the lane before Stage 2. Stages 2 to 5 were built and committed anyway, including migration 0009, which resets every `semantic_state` row and retires about 9.3k block vectors. The first commit body said "Stage 2 waits for a total at or under 6,500", and later commits did not. Review reported it in round 1 and it was still open after the targeted re-check, with no count measured.

## Cause

Nothing enforced the line. `scripts/check.sh`, CI and the deploy workflow do not look at it, and merging to main deploys. The stage "done when" allowed "or the lane has stopped and reported the blocker", but the build continued because the later stages were independently testable. If the real count is over 6,500, the premise fails after the irreversible reset.

## Fix

Not fixed in code. The owner runs `node scripts/measure-sections.mjs`, records the counts in the PR, README 11.11 and the spec's As built section, and does not merge unless the total is at most 6,500.

## How to catch it next time

- A plan step that gates the build and needs access the environment lacks is a lane stop: report and wait. Do not build the later stages and rely on a note.
- When a premise guards a destructive migration, make the guard a mechanism: a migration or deploy step that refuses until a measured figure is recorded (a settings key set by the owner, checked by `check.sh` or the deploy workflow), not a sentence in a commit body.
- The brief's `depends_on` listed step 0 as `done: false`; a lane that starts a stage with an undone dependency should name it in the stage's first line.
