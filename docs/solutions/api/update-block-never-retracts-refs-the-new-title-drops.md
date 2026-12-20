---
title: update_block added refs from the new title but never retracted the old ones, so a title that dropped a link kept its backlink (fixed in patch 0070)
area: api
tags: [update_block, batch_update_blocks, block-refs, backlinks, save-block, stale-refs, refresh_refs, rebuild-block-refs, cardinality-many, audit-log, false-positive-check]
seen:
  - 2026-11-08 – item 31, patch 0037, review round 2 (r2-correctness-1, refuted as pre-existing)
  - 2026-12-20 – LC-117, patch 0070 (confirmed on HEAD and fixed; one investigate round, no refuted hypotheses)
promoted_to: ["REVIEW.md (API and patches: a derived attribute on update)", "CLAUDE.md Gotchas"]
---

## Symptom

A block `see [[Example]]` updated to `plain text` still appears in `get_page_backlinks` for Example. A review finding claimed this was new in patch 0037 for code and math titles (a verbatim title adds no refs, so the old ones stay). A skeptic showed the same on the base.

## Cause

The handler builds `:block/refs` from the new title's links only and passes it to `outliner-core/save-block!`. `-save` retracts only `:block/warning`, and `remove-orphaned-refs-when-save` cleans orphaned pages, not the block's own ref datoms. The app avoids this because `wrap-parse-block` always sends a fresh `:block/refs` computed from the parsed content. Nothing on the server rebuilds refs after a save.

## Fix

Patch 0070 (LC-117). Inside the same `atomic-write!` (one tx id), after `save-block!` in `apply-block-update!` and in `refresh_refs` apply, the handler retracts the block's stored refs that its new title, tags and property values no longer justify. It covers `update_block`, `batchUpdateBlocks` and `refresh_refs`. Verbatim (code, math) and E2EE titles keep no content refs, so they drop them too; patch 0037's "refs unchanged" test was renamed and now pins refs-before explicitly. Tests: `semantic_update_block_refs_test.cljs` (all ten title cases on both paths, backlinks, tag and property survival, verbatim, `refresh_refs`, and pass-before-and-after controls).

Traps the fix hit:

- The justified set cannot come from `outliner-core/rebuild-block-refs` alone. It uses `db-content/get-matched-ids`, which matches `[[uuid]]` only, so for `see ((target))` it returns nothing and would drop a ref patch 0069 stores on purpose. Union it with the refs `prepare-block-title!` prepared.
- `rebuild-block-refs` also adds refs the server never stored (a `Tags` property-key ref on a tagged block). Retract only (old minus justified); do not adopt its output as the new set.
- Refs from Logseq's own ref properties (comments, reactions) must survive.
- `remove-tags-when-title-changed` already retracted the inline tag from `:block/tags` but left the `:block/refs` entry, which is why `x #Topic` -> `plain text` showed tags `[]` and refs `[Topic]`.
- `refresh_refs` could not repair the state before: it only picks titles containing `#`, `[[` or `((`, so a block already changed to plain text was never a candidate.

Deferred (backlog): `connector/src/audit/snapshot.ts` stores only `{uuid, page-id, before}` for a refresh, and the `getBlocks` snapshot for `update_block` has no refs, so the dropped refs do not reach `get_activity_log` and an apply that only drops refs looks like a no-op there.

## How to catch it next time

- Any cardinality-many attribute written through `save-block!` or an upsert map is add-only. If a handler derives it from input (refs from a title), the update path must retract what the new input drops; the outliner and `-save` do not, and the app only gets this from its worker pipeline, which db-sync never runs.
- Test an update that removes each form (`[[link]]`, `#tag`, `((uuid))`, embed) and read raw `:eavt` datoms, with survival controls for tags and property-value refs. A fixture that only adds refs cannot see the gap.
- Before accepting "this change made X stale", run the same input with a plain-text control block on the base path (this is how item 31's finding was correctly refuted as pre-existing).
- A derived-data fix that touches state an audit or activity log snapshots should say what the log keeps of it.
