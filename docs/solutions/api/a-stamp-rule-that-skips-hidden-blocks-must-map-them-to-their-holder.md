---
title: A stamp rule keyed on the datoms a write changed, with hidden blocks excluded, stamps nothing when the write edits only a hidden value block; map it to its holder through :avet, not :block/parent
area: api
tags: [edit-stamps, editedBy, value-block, holder, stamp-tx, stamp-target, update-block, batch-update-blocks, avet, activity-page, shared-value-block]
seen:
  - 2026-12-20 – item LC-105 (PR 39 item 62b), patch 0072
promoted_to: ["REVIEW.md"]
---

## Symptom

`update_block` on the hidden block that holds a text property's value answered 200 and the new value read back on the holder, but nothing carried `editedBy` or `claudeEditedAt`, so the edit was missing from the Claude Activity page. The report said the stamp landed on the value block. That half was never true: patch 0034 excludes value blocks on purpose, and the stamped set was empty. Only the missing holder stamp was real.

## Cause

`stamp-tx` takes the entity of each qualifying datom the write produced, then `stamp-target?` drops anything with `:logseq.property/created-from-property`. `update_block` and `batch_update_blocks` write only `:block/title` on the value block. The holder's `[holder :user.property/x value-id]` datom does not change, so no datom qualifies for the holder and the only qualifying entity is filtered out. `set_block_property` on the holder worked because it does change that datom. Two traps for the fix: `:block/parent` names the owner only for text and URL value blocks (number and default value blocks are parented to the property), and a number value block can be shared by several holders.

## Fix

Patch 0072 adds `value-block-holders` to `stamp-tx`: for each excluded value block, find holders with an `:avet` lookup on the property ident and the value block, keep those that pass `stamp-target?`, and stamp them in the same transaction. The value block stays unstamped (a stamp there shows in no read and would list hidden blocks), a shared value block stamps every holder, and a page holder, a property default value and a choice stamp nothing. `batch_update_blocks` shares `authored-write!`, so it needed no separate change. The 0068 stamp-conflict guard runs before the stamp is chosen, so it still refuses with nothing written.

## How to catch it next time

- A rule that says "stamp what the write's datoms changed" has a hole wherever a write changes a hidden dependent and not its owner. For each write tool, ask which entity the owner reads as changed, and whether a datom on it moved.
- Put a row per write route in the stamps table test, including a value-block edit, a batch with a mix of holders and a plain block, and a shared value block. Pin that the value block is still never stamped.
- Add the guard case that passes before the fix (a decoy `editedBy` gives 409 and nothing is written) so the fix can't weaken it.
- Triage a report by the raw read first: half of this one (the stamp on the value block) was refuted on HEAD.
