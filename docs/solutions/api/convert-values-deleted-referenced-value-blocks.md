---
title: A handler that calls delete-blocks! must count what refers to the blocks, and a ref property's referrer is the holder, not its hidden value block
area: api
tags: [convert-values, delete-blocks, references, embed, block-link, hidden-value-block, acknowledge-references, dry-run, destructive]
seen:
  - 2026-11-07 – item 26 defect 4, patch 0030 (round 1 r1-tests-1, round 2 skeptic refuted r2-correctness-1)
  - 2026-11-22 – blank-blocks-sync-status, patch 0056 (r1-correctness-1, r1-integrity-1): `deleteBlankBlocks` counted referrers through `reference-attributes`, which drops Logseq's own properties, so a blank block that a comment thread, reaction, view or history entry pointed at was listed and deleted with the comments under it
  - 2026-11-23 – blank-blocks-sync-status, review round 2 (r2-integrity-1, r2-correctness-2, r2-light-1; fixed): `referrer-ids` drops hidden referrers, so a blank block referenced only from the Recycle bin (or a recycled page, or a hidden block) was listed and deleted, breaking a link a restore brings back; and `internal-reference-targets` read every `:block/parent`, `:block/page`, created-by-ref and other internal ref datom in the graph on each call (59 to 74 ms for a one-page dry run beside 100,000 blocks, 7 to 8 ms after the fix)
promoted_to: ["REVIEW.md", "CLAUDE.md Gotchas"]
---

## Symptom

`updateProperty` with `convert_values: true` returned 200 and deleted the old text value blocks even when other blocks referred to them. A `[[uuid]]` in a title was flattened to plain text, an embed (`:block/link`) became an empty block, and another property's value pointing at the block was dropped. The dry run gave only `{values, holders}`, so the owner had nothing to approve against.

## Cause

Patch 0026's `validate-conversion` read only the converted property's own `:avet` datoms, and `convert-values!` called `outliner-core/delete-blocks!`. Neither the outliner nor the db layer refuses a delete because of references. The `ldb/transact!` delete hook rewrites `[[uuid]]` referrers to the block's title and retracts `:block/refs`, and `retractEntity` silently drops `:block/link` and ref-property values. The reference-counting helpers from patch 0011 (`reference-attributes`, `referrer-ids`, `block-reference-count`) existed but were not called on this path.

Two traps while fixing it:
- The converted property's own attribute is in `reference-attributes`, so it must be left out or every holder counts as a referrer of its own value.
- When another node property holds the link, `referrer-ids` returns that property's hidden value block, not a block the owner can see. The refusal must name the blocks that hold that value (through the property's `:avet` datoms, or the block the value sits under when nothing holds it), and count those, deduplicated.

## Fix

Patch 0030 adds `acknowledge-references` to updateProperty, a `deleted` and `referenced` count in the `converted` response (dry run included), and a 409 naming the property and the count when referenced value blocks would go and the flag is absent. A call that needs both this flag and `acknowledge-holders` names both. Nothing is written on refusal.

## How to catch it next time

- Any handler path that deletes blocks the caller did not name individually needs a reference count, a dry-run count and an acknowledgement, the way item 12's deletes have. Grep new `delete-blocks!` calls in a patch for it.
- Test one referrer per mechanism: `[[uuid]]` title, block ref, embed (`:block/link`), a node property value, a cardinality-many node property value, plus a case where the only link is the converted property itself (expect 0).
- Pin the refusal body shape (which keys are present) and the singular and plural wording, not only the status. Round 1's mutations survived until the shape was asserted.
- `reference-attributes` leaves out Logseq's own (internal) ref properties: `:logseq.property.comments/blocks`, `:logseq.property.reaction/target`, `:logseq.property/view-for`, `:logseq.property.history/block`. A guard built on it alone misses them, and `delete-blocks!` then removes the target together with the comments, reactions and views under it. Patch 0056 reads just those four (the other built-in node and entity properties point at pages, users, classes or the Recycle bin's bookkeeping, and reading all of them, `:block/parent`, `:block/page` and created-by-ref included, cost every call a pass over the graph), with the graph's other reference attributes, from raw `:avet` datoms per blank leaf (`blank-reference-attributes`, `referenced?`), so the cost follows the candidates. Filter by the schema, or a dry run answers 500 (`Attribute ... should be marked as :db/index true`). Test one blank leaf per internal property, and mutate each away.
- Count referrers from raw datoms, not `referrer-ids`, when the question is whether a delete breaks something: `referrer-ids` keeps only visible referrers, so a link from a block in the Recycle bin, on a recycled page or hidden (`hide?`) didn't count, and restoring the page brought back a link to a deleted block. Test each of those, and a recycled Comments area.
- A `((uuid))` written through the API used to get no `:block/refs` (the handler parsed only `[[...]]`), so this guard couldn't see it, and nor could upstream's delete hook, which turns a `((uuid))`, `{{embed ((uuid))}}` or `[[uuid]]` into the deleted block's title only in titles that refer to it (LC-116). Patch 0069 stores the ref, as the app's parse does, for `((uuid))` in any letter case, `{{embed ((uuid))}}` and a labelled link to `((uuid))`, outside code. The hook's `((uuid))` match is case-sensitive and lower case, so the patch stores a ref's text in lower case, as the `[[uuid]]` path does; an upper-case `((UUID))` was otherwise left dangling by a delete. Only the occurrences the parse reads as refs are lower-cased: a copy of the same `((UUID))` in a code span or fence keeps its case (each occurrence gets a placeholder uuid and the marked title is parsed once, only when something would change). A block's ref to itself stores no ref and keeps its case, as the app's pipeline drops it; `refresh_refs` prepares its preview the same way as its apply, or it reports a self ref as a change it never writes. A ref to a block the same insert creates (a sibling, parent, child, a child of a later block or another batch entry) is added once that block exists, in the same transaction. The block-ref parse runs only on titles with a uuid outside a `[[uuid]]` link, since every stored link holds one and `refresh_refs` would otherwise parse each candidate twice. Text stored before the fix still has no ref until the block is next written: `refresh_refs` doesn't repair it (it picks only titles with `#` or `[[`, and counts only title and tag changes).
