---
title: The handler's title parse read only [[...]], so a ((uuid)) block ref stored no :block/refs and every reference guard was blind to it
area: api
tags: [block-refs, double-parens, prepare-block-title, page-ref-values, refs, convert-values, delete-guard, hand-transacted-fixture, refresh_refs, case-sensitive-hook]
seen:
  - 2026-11-07 – item 26 defect 4, patch 0030 (a ((uuid)) gap was refuted as "not reachable from the app" and left as a Known limit; the test hand-transacted the ref)
  - 2026-12-19 – LC-116, patch 0069 (reproduced through handle-http: stored refs [] and the guards counted 0)
promoted_to: ["REVIEW.md"]
---

## Symptom

A block written through the API with `See ((<uuid>))` stored the text but no `:block/refs` datom. `convert_values` dry-ran `referenced 0` and then deleted the referenced value block (200, not 409). `deleteBlankBlocks` listed a blank block that such a link pointed at, and the delete reference counts said 0. README 11.8 said a `((block ref))` refuses the call with 409, which was false for API-written refs. The same title with `[[<uuid>]]` stored the ref and was refused.

## Cause

`prepare-block-title!` builds `:block/refs` from `page-ref-values`, which matches `page-ref/page-ref-re` (`[[...]]`) only. Every API write path goes through it (block trees, `update_block`, `batchUpdateBlocks`, `insertBlockChildren`, `refresh_refs`), and nothing below it extracts refs: the db-sync server never calls the outliner pipeline's `rebuild-block-refs`. The app's parse stores a ref for `((uuid))` (`gp-block/with-block-refs`), so the server diverged from the app in the patched handler.

The gap stayed hidden for three reasons worth remembering:
- The existing test hand-transacted `:block/refs` for the `((ref))` case, with a comment that the app stores one. The suite was green while the API path stored nothing (a second case of `docs/solutions/testing/stubbed-outliner-hid-block-placement.md`).
- The 0030 lane saw the gap and refuted it as unreachable, because the app writes `[[uuid]]`. But Claude can reach it: `get_page_outline` with `uuids: true` ends each line with a `((uuid))`, and folded blocks show that form, so a model copies it into a write.
- Upstream's delete hook rewrites only lower-case `((uuid))`, `{{embed ((uuid))}}` and `[[uuid]]`. An upper-case `((UUID))` stored a ref but was left dangling by a delete, so the stored text has to be lower-cased too.

## Fix

Patch 0069 resolves `((uuid))` (any letter case, embeds, labelled links, outside code spans and verbatim titles) to a `[:block/uuid id]` ref on all six write paths, de-duplicated with page refs, and lower-cases only the occurrences the parse reads as refs. A ref to itself stores none (the app drops it), and `refresh_refs` previews with the same self-id as its apply. A target created by the same call (a sibling, parent, child or a later node) is added once it exists, in the same transaction. The parse runs only when a title has a uuid outside a `[[uuid]]` link.

Not fixed: text stored before 0069 still has no ref until the block is written again. `refresh_refs` picks only titles containing `#` or `[[` and applies only title and tag changes, so it cannot repair these (see the backlog item).

## How to catch it next time

- When a handler builds `:block/refs` itself, list the ref forms the app's parse stores (page link, tag, `((uuid))`, embed, labelled link) and test each through every write path, reading the stored datoms, not the response.
- A test that hand-transacts a datom "as the app does" proves the reader, not the writer. Add a sibling that writes the same input through the real route.
- A refutation of "not reachable from the app" is not enough: ask whether Claude's own read output (`uuids: true`, folded blocks) hands it the form.
- Where the stored text is later matched by an upstream hook, check the hook's regex for case and form, and normalise what you store.
- LC-117's ref retraction must treat these refs as content refs, not tag or property-value refs.
