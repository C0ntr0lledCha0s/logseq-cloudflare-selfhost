---
title: Contract wording that says content is protected must list exactly which calls refuse it, built from the tool table
area: connector
tags: [contract, private, server-instructions, connector-help, wording, snapshot-plan]
seen:
  - 2026-12-19 – LC-145, patch 0067 (r2-correctness-3 reworded twice and still open after the targeted re-check)
  - 2026-12-20 – LC-118, patch 0071: the createPage 409, tool text and README told Claude to clear `hide?` with `delete_block_property`, which the connector always refuses (its `getBlocks` pre-read leaves hidden pages out); the first wording said no tool could, also wrong until probed. Advice in an error text is contract wording too: try the suggested call through the connector
promoted_to: ["REVIEW.md"]
---

## Symptom

After the read filters landed, the server instructions said "writes and deletes that would change Private content are refused". A review probe inserted under a Private block (201) and the response carried the Private page's title and the block's text. After the wording was narrowed to "overwrites and deletes are refused", a second probe showed `refresh_refs` with apply still rewrote a block whose `get_block` answered 404 and returned its text.

## Cause

The sentence was written from the intent ("Private is protected") instead of from the code. Which writes refuse Private content is decided per tool by `SNAPSHOT_PLAN` (`connector/src/audit/snapshot.ts`): tools with source `none` (inserts, capture, create_task) and tools that never read first (`refresh_refs`, `delete_tag`, `delete_property`, moves into Private content) refuse nothing. Each rewording listed the exceptions the reviewer had just named, so the next unlisted tool broke it.

## Fix

Narrowed SERVER_INSTRUCTIONS, `connector_help`, the skill (section 5) and README 11.8, and added a contract test (`audit-snapshot.test.ts`) that failed on the old wording. The `refresh_refs` exception was still open at the end of the lane: either list it (and extend the test), or skip Private candidates in `refresh-candidates`.

## How to catch it next time

Generate the list of exceptions from the tool table instead of writing it by hand: a test that iterates every write tool, drives it at a Private target on a seeded graph, and asserts the documented outcome (refused, or reaches it). The wording is then derived from that table. Review question: for each tool that writes, does a probe at a Private target refuse, and does the doc say so?
