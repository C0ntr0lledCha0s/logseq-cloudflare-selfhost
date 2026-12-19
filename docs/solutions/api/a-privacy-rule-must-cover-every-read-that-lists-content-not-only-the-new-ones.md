---
title: A privacy rule must cover every read that lists content, not only the reads added after it
area: api
tags: [private, search, read-path, privacy, datalog, backlinks, get-block, list-tasks]
seen:
  - 2026-12-18 – LC-141 (raised 2026-11-30)
  - 2026-12-19 – LC-145, patch 0064 (the follow-up sweep; review found four more leaking reads)
promoted_to: ["REVIEW.md"]
---

## Symptom

`search_graph` returned a block from a page tagged Private, with its full text and page id, and `semantic_search` passed it through as a keyword hit. `datalog_query`, `kb_index`, the semantic index and the health checks all left the same page out, and `connector_help` told Claude that Private content never comes back.

## Cause

The Private rule (`datalog/private-ids`, patch 0039) was written for `datalogQuery` and then adopted, one handler at a time, by the reads added after it (health, schema, change feed, sync status, blank blocks, named queries). `searchGraph` predates it (patch 0004) and filters only `entity-util/hidden?`, which covers hidden pages and the Recycle bin but not the Private tag. Nobody went back to the older list reads when the rule was introduced, and the connector's semantic search reuses `searchGraph` for its keyword leg, so the gap reached two tools.

## Fix

`patches/0063-semantic-search-leaves-out-private-content.patch` adds `datalog/private-pred`, a memoised per-request `private?` built on `named-queries/private-fn`, which answers as `(contains? (private-ids db) e)` does without building the whole set. `search-results` drops every match it marks private. The check runs only on titles that matched, after the cheap type and hidden filters, and walks up each match's parent and page edges once per request, so its cost follows the matches, not the graph. The regression test (`semantic_search_private_test.cljs`) seeds a Private page, a page with a tag extending Private, a Private block with a child and grandchild, and a recycled page, through the real handler, and failed on all five assertions before the fix.

## Second occurrence: LC-145 (patch 0064)

The "still to check" list above was real. A repro through the real handlers failed 12 of 13 assertions: `getPageBacklinks`, `listPageReferences`, `listTagObjects`, `getBlock`, `getBlocks`, `getPageOutline`, `getPage`, `listPageBlocks` and `listPages` all answered 200 with Private text. The list was incomplete, though: review then found `listTasks` and `list_favorites` still returning Private tasks, a visible block's node property whose value is a Private block (the value's full text comes back), `refreshRefs` previews (before and after text, and title resolution), `suggest_links` echoing a dropped page's title, and a visible block whose text links `[[Private page]]`. Patch 0064 adds `find-readable-entity` (`find-visible-entity` minus `private?`) so by-UUID reads answer 404 as hidden, not 403, and puts `private?` in `indexed-reference-response` before `take` so cursors and totals stay right.

The fix also changed what the connector can do. A pre-read that goes through `getBlocks` now lists a Private id as missing, so `delete_block` and `delete_page` on Private content are refused with a "hidden, in the Recycle bin or not found" error that does not say Private, and `suggest_links` reports a page made Private as "deleted". A read filter silently changes every caller that uses a read as a pre-check (audit snapshots, verify read-backs), so grep the connector for callers of each filtered route.

## How to catch it next time

When a rule like Private is introduced, list every handler that returns titles or text (`grep -n "defn- .*\\(search\\|list\\|outline\\|backlink\\|reference\\|task\\|favorite\\)" handler/semantic.cljs`) and either apply the rule or record why not. Do it from the route table, not from memory: the first sweep missed `listTasks`, `list_favorites` and `refreshRefs`. Seed one test graph (Private page, a tag extending Private, a Private block with a child and grandchild) and run every read and every write-with-preview against it; assert no private word in any body. Then check three side channels: a value or link inside visible content that points at Private content, a count or cursor that includes it, and a connector caller that used the read as a pre-check.
