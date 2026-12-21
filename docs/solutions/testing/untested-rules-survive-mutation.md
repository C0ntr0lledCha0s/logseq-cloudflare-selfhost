---
title: Each rule a fix adds needs a test case where that rule decides the outcome
area: testing
tags: [mutation, regression-test, ranking, scope, test-gap, test-that-never-failed]
seen:
  - 2026-11-06 – item 25, patch 0021, review round 3 (r3-tests-1, r3-tests-2)
  - 2026-11-06 – item 23, patch 0022, review round 3 (r3-tests-1): removing `(js/isFinite n)` from `number-text` left 312 tests green, so "NaN" was stored and read back as null
  - 2026-11-06 – item 26, patch 0026, review round 3 (r3-tests-1): weakening `own?` or `choice?` in convert_values left the suite green; fixed with a test that points a holder at another property's value block and at another property's choice
  - 2026-11-07 – item 17, patch 0028, review rounds 1 to 3 (r1-tests-1, r2-tests-1, r2-tests-2, r3-tests-1): the batch-insert dry run's "fail when the context read fails" rule, the label segment floor and separator guards, and the journal-date lookup in batch insert each survived mutation until a test made them decide the outcome
  - 2026-11-07 – item 26 defect 4, patch 0030, round 1 (r1-tests-1): four convert_values reference rules survived mutation until tests pinned the 409 body shape (references-only has no `retired`, retire-only has no `converted`) and the singular wording
  - 2026-11-07 – item 26 defects 1 and 2, patch 0031, round 1 (r1-tests-1): the isResetExistingValues rule (a single tag adds, only a list replaces) in the final-tags overlay left the namespace green when mutated; a test where that rule alone decides the outcome killed it
  - 2026-11-07 – item 28, rounds 1 to 3 (r1-tests-1 to 3, r3-tests-1): the snapshot cap, the first-entry-returned-whole rule and the audit page filters needed tests where that rule alone decided the outcome; each new rule was then mutated in a scratch copy
  - 2026-11-08 – semantic-search recency and importance ranking, round 1 (r1-tests-1): the deleted-row filter on the signals candidates (`uuid ?? []`) survived mutation to `uuid ?? m.id`; a test that deletes a block's row and then runs memory mode and `updated_after` killed it
  - 2026-11-08 – edit-service-token-scope, round 1 (r1-tests-1): the expired-token edit refusal at exactly `expires_at` (`<=`, matching verification) survived `<=` to `<`; a test with the clock standing on the boundary and the millisecond before killed it. Boundary operators are rules too
  - 2026-11-07 – service-token-cloud-sessions, round 1 (r1-tests-1, r1-tests-2): the wizard read-back check compared only the length of `graph_ids`, so a swapped, duplicated or different single graph passed, and nothing pinned that a token shows as expired at exactly `expires_at`; tests that tamper without changing the length and sit on the boundary killed both
  - 2026-11-08 – item 22 (suggest_links), stage 2 (s-2-1): the builder reported 58 of 58 mutations killed, yet `taken = c.words.length` to `taken = 1` (a shorter title inside a longer match was also suggested, giving overlapping spans) and removing the once-only `already_linked` check left 72 tests green; the stage's own re-run of mutations caught it, so verify a builder's kill count rather than quote it
  - 2026-11-08 – item 31, patch 0037, stage 1 check (s-1-1): the `final-tags` rule that keeps Code, Math and Quote under an `isResetExistingValues` tag list left 323 tests green when mutated, while four other mutations each failed tests; the lane's stage check (a scratch-copy mutation run) found it and a test where the kept class alone decided a class-restricted property closed it
  - 2026-11-09 – item 40, patch 0039, stage 1 (s-1-2): the `:db/cas` refusal, the pull-source refusal in `:find` and the `:keys` count check survived mutation although the commit message and builder's report said each refusal had a direct test; a claim of coverage needs the mutation run, not the author's word
  - 2026-11-17 – item 40, named queries as code (should-fix deferred): three named bounds (tasks, page-blocks, decisions) can never be the one that refuses, because the reads backstop trips first, so their documented 422s are unreachable and untested
  - 2026-11-20 – item 51 (Connector #51), review round 1 (r1-tests-1, r1-tests-2): three diagnostic branches of `readAnalytics` (the unfiltered read's GraphQL-error note and the no-account answers for the periodic and unfiltered reads) could be deleted with the suite green, because the stub never reached them; the stub gained a per-query override so each branch decides a test
  - 2026-11-22 – item 52, patch 0054, review round 1 (r1-tests-1, r1-tests-2, r1-tests-3): three resolver rules (drop hidden built-in pages, count a journal as a page, a failed client_property suppresses the client error) survived mutation until the refusal table gave each its deciding case; a stage 'pushed' check meanwhile cost four identical findings, none about code
  - 2026-11-22 – blank-blocks-sync-status, review round 2 (r2-tests-1): `checkSyncStatus` promised to bound the median of three warm runs, but every test used one delay for all calls, so taking the minimum or maximum stayed green; per-call delays killed it. Deferred should-fix in the same lane: no test decides the Recycle-bin filter in `remaining-blocks`
  - 2026-12-18 – section embeddings, stage 3 check (s-stage-3-2): the builder skipped the daily-budget `changed>0` guard as "no test; low risk"; the checker ruled that not a valid skip reason and a test where only the guard decides the outcome was added
  - 2026-12-21 – LC-169, review rounds 1 and 2 (r1-tests-1, r1-tests-2, r1-tests-3): a failure-message fixture that failed at `git apply --check` never reached the capture of the real apply's reason, and the only ref tested was the pinned one; both needed a fixture where that step alone decided the outcome (a git shim; a ref passed as an argument). A README test that matched `/fork/i` stayed green when the sentence was flipped to "gets its own check" (mutation M6), so a prose assertion must match the claim, not a keyword
promoted_to: ["REVIEW.md"]
  - 2026-11-17 – item 40, named queries as code (should-fix deferred): three named bounds (tasks, page-blocks, decisions) can never be the one that refuses, because the reads backstop trips first, so their documented 422s are untested and unreachable; a bound that no test makes decide the outcome is dead text
  - 2026-11-19 – item 33, patch 0044, review (should-fix): the same `isFinite` rule, now in `free-text-value?`, survived mutation while the commit claimed every rule was mutation-checked; it is unreachable over HTTP, so say so in the test or commit instead of claiming a check
---

## Symptom

Patch 0021's tests failed without the fix, as REVIEW.md asks, yet seven of the rules the fix added and documented (pages before blocks, class match, user over built-in, hidden excluded, tags from the `Tags` property, the Task scope in `create_task`, the scope for batch entry properties) could each be removed with a one-line edit and the full db-sync suite (301 tests) stayed green.

## Cause

"The test failed before the fix" was checked for the fix as a whole, not for each rule. Every lookup in the tests left at most one candidate after the earlier filters, so the ranking rules never chose anything. No test set tags through a `Tags` key or used a tag-scoped choice on the task and batch paths, so a nil scope behaved the same as the real one.

## Fix

None in the lane yet: the findings were open at the end. The reviewers' suggested cases are in the PR (a page and a block sharing a title, a class-tagged and an untagged page, a built-in and a user page, a recycled page, `Tags`-set scope, a scoped Status on `create_task`, a scoped choice on a batch entry's page properties).

## How to catch it next time

- For each branch or rule the change adds, make the one-line mutation that removes it in a scratch copy and run the suite. A survivor is an untested rule.
- Build each case so that, without the rule, at least two candidates remain or the scope is the only thing that rejects the value.
- A rule that scopes by owner (this property's value blocks, this property's choices) needs a decoy owned by another property that would be matched if the scope were dropped.
- When the description, `connector_help` or README promises a rule to Claude, there is a test that fails if it goes.
- A cap or bound that sits behind a coarser backstop may be unreachable. For each named bound, write the input that trips only it (backstop set high in the test) and check the refusal names it. If no input can, delete the bound and its documented message.
