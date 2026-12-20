---
title: A guard that sets an invariant on a block must be checked against every other path that can break it, including delete and type changes
area: api
tags: [authored-write, delete-node, edit-stamps, wrapper-guard, repair-route, query-block, invariant, display-type, lang, update-block, delete-block, property-paths, marker, guard-bypass, should-fix]
seen:
  - 2026-11-22 – item 49, patch 0050 (query blocks), review rounds 1 and 2 (r1-correctness-1, and about a dozen should-fix lines naming the same hole in different words)
  - 2026-12-19 – LC-104, patch 0068: the stamp-conflict guard lived only in `authored-write!`, so `delete_page`, `delete_tag` and `delete_property` (`delete-node!`, which calls `outliner-page/delete!` directly) answered 200 or 204 while block deletes answered 409
promoted_to: ["REVIEW.md"]
---

## Symptom

Patch 0050 stores a Query block only when its value block is an advanced query as Clojure code (`logseq.property/query`, no `display-type`, no `lang`). The insert path and the property paths refused anything else. Review still found ways to leave that state without tripping a guard:

- `update_block` with a fence, a `display-type` or `set_block_property` turned a Claude-made Query block into a code, math or quote block that kept its Query tag.
- Changing the value block's `lang` or `display-type` made later `update_block` calls answer 500 for good.
- `delete_block` on the value block removed the query, which `delete_block_property` already refused to remove.

## Cause

The guards were written per input path (insert, set, batch set, delete property), each asking "may this call write the query?". The rule is about the stored state: "a Query block's value block stays plain Clojure code". Every other writer of that state (update_block's title step, the display-type property, delete of the hidden child) is a separate route into it. The same shape as `docs/solutions/api/new-selector-form-needs-every-lookup-site.md`, but for a stored invariant instead of an input form.

## Fix

Patch 0050 closes the property paths and the delete-property paths, and guards `update_block` with the marker. The remaining routes were logged as should-fix for the owner (they need a decision on whether `delete_block` of a value block should refuse, and whether the owner's own Query blocks are in scope).

## How to catch it next time

- Write the invariant as one sentence about stored state, then list every tool that can change the block, its hidden children and its tags. For each, ask whether it can break the sentence.
- Test the invariant by reading the block back after each route, not only that the guarded route refuses.
- When a stage adds a guard, search the review's open list for "same hole, other route" before adding a new finding. Twelve should-fix lines in this lane were three holes.

## Second case: a guard inside a write wrapper (LC-104, patch 0068)

The invariant was "while a property titled `editedBy` is not the stamp property, every flagged write refuses 409" (`connector_help` promised it). `refuse-stamp-conflict!` was the first step of `authored-write!` (patch 0034), so only handlers that wrote through that wrapper refused. `delete-node!` (patch 0011) writes with `outliner-page/delete!` on `conn` and never reaches it. Nobody had listed the handlers that write outside the wrapper; spec 12 logged them only as a stamping gap, not as a guard gap.

Two more points from the fix:
- Wrapping the delete in `authored-write!` was the obvious fix and the wrong one: it would stamp the blocks whose `[[page]]` links the recycle rewrites (LC-106) and change the documented "deletes don't stamp pages, tags, properties" rule. Put the check up front in the handler instead, before the dry-run branch, so a dry run refuses too.
- A guard that refuses every write on a conflict also refuses the write that would clear it. Deleting the conflicting property is the one repair Claude can make, so `delete-node!` tries the delete on a dry-run copy and refuses only if `check-stamp-schema` still finds the conflict on that copy. The test deletes the conflicting property, then checks the next flagged write succeeds, and a plain block holding the stamp ident still refuses.

How to catch it: grep for the guard's callers, then grep for every handler that calls `outliner-*` or `transact` without going through the wrapper. A guard that lives inside a wrapper covers only the wrapper's callers.
