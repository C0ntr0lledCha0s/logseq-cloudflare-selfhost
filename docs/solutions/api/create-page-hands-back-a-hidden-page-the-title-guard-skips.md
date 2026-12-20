---
title: createPage answered 201 for a title only a hidden page holds, because the holder guard drops hidden pages and the outliner's "existing" branch hands them back
area: api
tags: [createPage, hidden, hide, recycle-bin, restore, title-holders, outliner-create, built-in-pages, d-with, e2ee, error-advice, pinned-side-effect]
seen:
  - 2026-12-20 – LC-118, patch 0071 (review rounds 1 and 2)
promoted_to: ["REVIEW.md"]
---

## Symptom

`POST /pages {"title":"Recycle"}` answered 201 with the built-in Recycle page's uuid. The same happened for `$$$favorites`, `$$$views` and any page with `:logseq.property/hide?`. A GET on that uuid answered 404 straight after, so the caller was told a visible page was created and could not read it. A recycled page was restored as documented, but the 201 body did not say so.

## Cause

`title-holders` removes every `entity-util/hidden?` entity, so a hidden holder never gives the 409. The outliner's `create` finds the page by `:block/name`, and for a top-level non-recycled page takes the "just return existing page info" branch: it returns the uuid and transacts nothing. Nobody had decided what that branch means for a hidden page. The 201 was pinned as a side effect by a test added for the "/" check (`semantic_write_guards_test`, patch 0039).

Review found three more edges of the same hole:
- A page hidden through a hidden namespace parent is not handed back at all (it carries `:block/parent`), so `create!` made a second page with the same name.
- A recycled page that also has `hide?` is restored but stays hidden.
- On an E2EE graph the names are ciphertext, so a name-based pre-check cannot run and the final-state check carries the rule.

The first fix's advice was wrong twice. The 409 told Claude to clear `hide?` with `delete_block_property`, but every connector block-property write pre-reads with `getBlocks`, which leaves hidden entities out, so the call is always refused. Round 1's "no tool can show it again" was also wrong in the other direction until the real call was probed.

## Fix

Patch 0071 runs the outliner's pure create first to see its branch and tx-data, applies the plan with `d/with`, and refuses with a 409 naming the page and uuid (`existing[].hidden: true`) when the page it would hand back or restore is still hidden afterwards. Nothing is written when it refuses. A holder hidden through a parent is refused up front (not on E2EE). A restored recycled page gets `restored: true`. Refusing rather than restoring keeps built-ins hidden. The message says to choose another title or ask the owner to clear `hide?` outside the connector.

## How to catch it next time

- When a guard filters a class of entity out of a lookup, ask what the next layer does with an entity the guard skipped. List the outliner branch for each hidden kind (built-in, `hide?`, recycled, hidden parent, journal) and give each a decision and a test.
- Decide on the final state, not the branch: apply the planned tx with `d/with` and check the page is visible. This also covers E2EE, where names cannot be compared.
- A test that asserts a 201 for an odd input may be pinning a side effect. Read why it was written before you keep it.
- Advice in an error text must be tried through the connector, on the same target: send the suggested tool call and see it succeed. A pre-read that filters hidden content refuses it.
- Related: `docs/solutions/api/an-up-front-refusal-must-follow-the-outliners-branches.md`, `docs/solutions/api/a-title-resolver-must-drop-built-in-hidden-pages-private-does-not-cover-them.md`.
