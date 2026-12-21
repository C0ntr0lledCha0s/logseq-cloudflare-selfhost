---
title: A fixed wall-clock bound in the release check with about 10% headroom fails on machine noise; prove a regression with paired runs, and bound work, not milliseconds
area: cost
tags: [not-a-bug, flaky-timing, release-query-check, BLANK_MS, paired-ab, noise, deleteBlankBlocks, dry-run, patch-0071, patch-0072, shared-machine]
seen:
  - 2026-11-20 – item 56 (F1 includes? 103 ms against F1_MS 100; see connector/an-issue-found-in-review-may-be-fixed-by-the-work-it-was-found-in.md, third instance)
  - 2026-12-21 – LC-105 (deleteBlankBlocks dry run 527 and 543 ms against BLANK_MS 500 on the 0071+0072 tree; no regression)
promoted_to: ["REVIEW.md Cost"]
---

## Symptom

`scripts/release-query-check.mjs` failed its `deleteBlankBlocks` dry-run line (10,000 blocks, lists 100 of 5,000, bound `BLANK_MS` = 500 ms, median of three) on the tree with patches 0071 and 0072: 543 ms, then 527 ms in two full gates. Each patch alone had passed (367 and 345 ms), so it looked like an interaction between them, and PR 111 (0072) was held.

## Cause

No code regression. The dry run is a pure read of `db` (`delete-blank-blocks` calls `blank-dry-run`, `private-ids`, `resolve-blank-pages`, `blank-reference-attributes`, `template-root-ids`). It never reaches `dry-run-conn`, `authored-write!` or `stamp-tx`, so 0072's `value-block-holders` is unreachable from it, and 0071 changes only the `pages-create` branch. The compiled release code around the dry run is the same in the base and combined bundles once identifiers are normalised.

The bound is the problem. On a shared 4-core machine the same code spreads about 90 to 100 ms from p10 to p90, and the base (0070) code alone measured 422 to 492 ms gate medians on the day of the failure (331 to 446 ms a day earlier). Against 500 ms that leaves 0 to 10% headroom on a slow day. Other lanes' benches ran at the same time (load 2.0 to 2.7), which is a confirmed source of contention. The 100k-block seed time did not track the dry-run time closely, so it is a poor single covariate.

Measured evidence for "noise":
- Four release bundles (base, 0071, 0072, both), 12 interleaved rounds with the order rotated, pooled warm medians 454, 448, 451 and 469 ms (n=33 each). The 15 ms gap between base and both is far below the in-variant spread.
- Paired A/B inside one Node process (both bundles on identical seeded graphs, dry runs alternating, order flipped, 30 pairs): both-minus-base median +1 ms, mean -1.9 ms, sd 63 ms; both was faster in 14 of 30 pairs.
- A lone base run gave a 492 ms gate median and a 543 ms single run.

## Fix

None to 0071 or 0072. The lane closed LC-105's bound failure as not-a-bug. The sound options, in order: (1) bound deterministic work (datoms read, blocks judged) with a counter and keep a wall-clock line only as a generous guard tied to the Durable Object CPU limit; (2) time a fixed calibration workload in the same process and bound the ratio; (3) at least take more warm runs (nine or more) and print a machine-speed covariate. Any absolute bound is justified from a recorded base distribution, never from one lane's numbers, and is not loosened without that evidence.

Applied in the same PR: the release check takes the dry-run median over nine warm runs (`BLANK_WARM_RUNS`) and prints the load and core count beside the timings; `scripts/check.sh --upstream` warns in its summary when the load was at least half the cores before it started; the investigator (step 10) and lane-bug's probes check a timing report for noise first. The bound stays 500 ms. A deterministic work count or a same-process calibration ratio would need the handler to report its work, and is not done yet.

## How to catch it next time

- A failure that appears only when two changes are combined, while each alone passes, is not yet an interaction. First read which code the measured path reaches (does it call the new function at all?), then measure.
- Never compare runs from different days or from gates run at different times. Build the variants, interleave them with the order rotated, run at least a dozen rounds, and report median, p10, p90 and max per variant. Add one paired A/B in a single process (alternate the two bundles on identical graphs) and look at the paired difference and its sd.
- Check the machine first: `uptime` load and other lanes' benches. Do not run the gate while another lane benches.
- A pinned-regression test for this kind of claim is a paired A/B (fails when the paired median difference exceeds a share of the base median) or a deterministic work count, not another absolute millisecond bound.
- Same family as the third instance of [an issue found in review may be fixed by the work it was found in](../connector/an-issue-found-in-review-may-be-fixed-by-the-work-it-was-found-in.md): re-measure on HEAD before touching a bound.
