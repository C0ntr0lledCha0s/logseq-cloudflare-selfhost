---
title: A privacy rule must cover every read that lists content, not only the reads added after it
area: api
tags: [private, search, read-path, privacy, datalog]
seen:
  - 2026-12-18 – LC-141 (raised 2026-11-30)
promoted_to: []
---

## Symptom

`search_graph` returned a block from a page tagged Private, with its full text and page id, and `semantic_search` passed it through as a keyword hit. `datalog_query`, `kb_index`, the semantic index and the health checks all left the same page out, and `connector_help` told Claude that Private content never comes back.

## Cause

The Private rule (`datalog/private-ids`, patch 0039) was written for `datalogQuery` and then adopted, one handler at a time, by the reads added after it (health, schema, change feed, sync status, blank blocks, named queries). `searchGraph` predates it (patch 0004) and filters only `entity-util/hidden?`, which covers hidden pages and the Recycle bin but not the Private tag. Nobody went back to the older list reads when the rule was introduced, and the connector's semantic search reuses `searchGraph` for its keyword leg, so the gap reached two tools.

## Fix

`patches/0063-semantic-search-leaves-out-private-content.patch` adds `datalog/private-pred`, a memoised per-request `private?` built on `named-queries/private-fn`, which answers as `(contains? (private-ids db) e)` does without building the whole set. `search-results` drops every match it marks private. The check runs only on titles that matched, after the cheap type and hidden filters, and walks up each match's parent and page edges once per request, so its cost follows the matches, not the graph. The regression test (`semantic_search_private_test.cljs`) seeds a Private page, a page with a tag extending Private, a Private block with a child and grandchild, and a recycled page, through the real handler, and failed on all five assertions before the fix.

## How to catch it next time

When a rule like Private is introduced, list every handler that returns titles or text (`grep -n "defn- .*\\(search\\|list\\|outline\\|backlink\\|reference\\)" handler/semantic.cljs`) and either apply the rule or record why not. Still to check after LC-141 (no Private filter in their code; not yet shown by a test): `getPageBacklinks`, `listPageReferences` and `listTagObjects`, which list referrers, and `getBlocks`, `getBlock` and `getPageOutline`, which read by UUID.
