# Section-level embeddings for the semantic index: design

Date: 2026-12-03
Issue: "Section-level embeddings for the semantic index" (no item number yet). Labels: enhancement, semantic, cost.
Upstream: `logseq/logseq` at `UPSTREAM_REF`, `deps/db-sync`, with patches 0001 to 0062 applied. This work adds **no patch** and migration 0010.
Branch: `claude/github-ci-actions-failing-nssmh3`, on top of the upstream bump (`8f2d2f9`, merged at `2c83e44`), 0 commits behind `origin/main`.
Tier: **full**. The change restructures stored data (a new vector id scheme, a full rebuild of the Vectorize index, migration 0010), changes how the Private-tag exclusion applies to embedded text, and touches the Free-plan budget.

Decisions marked **(brief)** come from the issue brief. Decisions marked **(panel)** come from the design panel's winning design ("minimal": page-packed sections built in the connector from the existing feed). Decisions marked **(graft)** are taken from the losing designs on the judges' advice. Decisions marked **(call)** were made while writing this spec, including where it changes a panel detail; each says why. The owner can overturn any of them. The ones most worth a second look are in section 11.

## 1. Goal

The semantic index stores one vector per content block. It is close to the Free plan's Vectorize storage limit and will reach the configured cap in about five weeks. After that the indexer stops with status `full`, and new blocks are never searchable by meaning. Many of the vectors carry little meaning: repeated template labels whose text is already in every child's breadcrumb, and blocks of one or two words.

This design embeds **sections** instead of blocks. A section is a page's top-level block and its subtree, or several short top-level blocks packed together, up to the model's input limit. Each block keeps its D1 row, so `semantic_search` and `suggest_links` still return block uuids, and the ranking signals stay per block. The vector count should fall to roughly a third of today's, and grow at about a third of today's rate.

Acceptance (brief):

1. The spec defines a section: heading/label parents, top-level blocks, packing and split rules up to the model's 1,500-character (about 512-token) limit, and page-level sections for flat pages. (3.1)
2. It says how a hit maps back to block uuids, so `semantic_search` and `suggest_links` still return block uuids. (3.5)
3. It covers incremental indexing when one child changes: Workers AI neurons, D1 rows read and written per cron run, `PAGE_SIZE` and `PAGES_PER_RUN`, and whether grouping happens in patch 0014's feed or in the connector. (3.3, 3.4, 5)
4. It shows that a private child, and hidden or recycled blocks, never leak into a section's embedding, and how per-block ranking signals (recency, references, demotions, `SHORT_BLOCK_WEIGHT`) carry over to sections. (3.5, 6)
5. It covers migration: the new vector id scheme, a full rebuild, reuse of the 384-dimension Vectorize index, and stale-vector-id handling. (3.2, 3.6)
6. It gives the expected vector count and headroom, with estimates traced to the sampled evidence. (5.1)
7. It compares option 1 (skip label blocks of two content words or fewer that have children), option 3 (sections), option 4 (age out old journal blocks) and hybrids, and recommends one. (3.8)
8. It lists the contract changes: `semantic_search`, `suggest_links` and `semantic_index_status` tool text, `connector_help`, `tools-manifest.json`, README 11.8 and 11.11, and the Logseq skill note. (4)
9. The spec is committed on top of the upstream bump commit on this branch, and contains no graph name or page uuids.

## 2. Context

Everything in this section was checked by reading the code on HEAD (`2c83e44`) or by running it. This is a feature, not a bug, so there is no failure to reproduce. The two live readings below were taken read-only on 2026-12-02.

**How full the index is (live, read-only).** `semantic_index_status` on the owner's main graph: status `ready`, 9,250 indexed blocks; the index as a whole holds 9,253 vectors (the other connected graph holds 3), `max-vectors` 13,000, 384 dimensions. 9,253 × 384 = 3.55M of the Free plan's 5M stored dimensions (71%). The usage workflow alerts at 70% (`scripts/usage-report.test.mjs`, "70% used"), so it already fails. At about 100 new blocks a day **(brief)**, 13,000 is reached in (13,000 − 9,253) / 100 ≈ 37 days.

**What the index stores.** `semantic_blocks` (migration 0002) has one row per indexed block: `vector_id` (primary key, `sha256(graphId:blockUuid)` cut to 24 bytes, base64url), `graph_id`, `block_uuid`, `page_uuid`, `page_title`, `breadcrumb` (JSON, the ancestors' full text, outermost first), `text`, `tags` (JSON, lowercased) and `hash` (SHA-256 of the embedded document). The document is `Page > crumb > … > text`, each crumb cut to 120 characters and the whole to 1,500 (`documentText` in `connector/src/semantic/document.ts`). `semantic_state.blocks` (migration 0003) is the per-graph row count, kept exact by triggers; the cap check (`store.total()`) and both status tools read it instead of `count(*)`.

**The only record of a Vectorize id is `semantic_blocks.vector_id`.** `orphans()` (store.ts) finds a disconnected graph's vectors through its block rows, the indexer deletes only ids it read from stored rows (indexer.ts, the `deletes` set), and `blocksFor` maps a Vectorize match to a block through the same column. Any migration that drops or rewrites those rows without first deleting the vectors leaves them in Vectorize for good. One of the panel's designs did exactly that; this design keeps every old id recorded until it is deleted (3.2).

**The feed (patch 0014).** `listBlockChanges` without `since` lists every content block in uuid order; with `since` it lists the blocks whose indexed text may have changed, and under `removed` the uuids that are no longer content blocks. Each block carries `page-id`, `page-title`, `breadcrumb` (ancestors' text), `text` and `tags` (the tags of the page, every ancestor and the block). `feed-block?` excludes pages, tags, properties, property values, blank blocks and anything `entity-util/hidden?`. Read upstream: `hidden?` is true for `:logseq.property/hide?` **or** `:logseq.property/deleted-at` on the block **or on any parent**, so recycled blocks and everything under a hidden or recycled block are not feed blocks. `feed-subtree-attrs` is `#{:block/title :block/name :block/parent :block/page :block/tags :logseq.property/hide? :logseq.property/deleted-at}`: renaming a block, moving it or tagging it re-lists its whole subtree. `:block/order` is **not** in the set and is not in the response, so the feed carries no sibling order.

**Graph-wide structure can't be counted with Datalog.** A read-only `datalog_query` counting top-level blocks (`[:find (count ?b) :where [?b :block/page ?p] [?b :block/parent ?p]]`) was refused: `query stopped after scanning 20,000 datoms (the scan cap)`. The section count therefore can't be measured through the connector's tools. It can be measured exactly from D1, because `semantic_blocks` already holds every indexed block's page, breadcrumb and text (5.1, plan step 0).

**The indexer per run.** One cron run a minute. `PAGE_SIZE` 50, `PAGES_PER_RUN` 2 across all graphs. Each feed page embeds the blocks whose hash changed in one Workers AI call, upserts them to Vectorize, deletes removed and private rows' vectors, then commits rows and cursor to D1 in one batch. Vectorize writes come before the D1 commit, so a failure repeats the page and the hashes make the repeat cheap.

**The query path.** `hybridSearch` (connector/src/tools/semantic-search.ts) embeds the query, asks Vectorize for the top 50, runs the keyword leg, reads candidates with one `blocksFor` call, drops vector ids with no row ("A vector whose row is gone was deleted moments ago"), applies `tag`, the signals request (memory mode or `updated_after`, at most `SIGNALS_LIMIT` 100 uuids), `min_similarity` and `demoteShortBlocks` (blocks of `SHORT_BLOCK_WORDS` 2 or fewer get similarity × `SHORT_BLOCK_WEIGHT` 0.75 for ordering, in questions of 3+ content words), then fuses with RRF. `suggest_links`' `related` leg embeds the draft, queries the top 20, maps vector id to page through `blocksFor` and keeps the best 5 pages.

**Eval baseline on HEAD (`2c83e44`).** `npx vitest run test/semantic-eval.test.ts --silent=false --disableConsoleIntercept`:

```
semantic eval: 12 questions, top 5
  mean keyword recall@5=0.17 MRR=0.17
  mean hybrid  recall@5=1.00 MRR=0.85
semantic eval, memory questions (relevance mode): 4 questions, top 5
  mean hybrid  recall@5=1.00 MRR=0.58
semantic eval, memory questions (memory mode): 4 questions, top 5
  mean hybrid  recall@5=1.00 MRR=0.88
```

These are the numbers the build must re-measure and justify (3.7).

## 3. Design

### 3.1 What a section is (panel)

A new pure module, `connector/src/semantic/sections.ts`, turns one page's stored rows into chunks. The unit of rebuilding is a **page**: packing needs every row of the page, because the connector can't tell whether a top-level block has children until it has seen them all.

1. **Group.** Take the page's rows from `semantic_blocks` (never feed data directly, see 3.5). The group key is `breadcrumb[0]`, or the block's own `text` when its breadcrumb is empty (a top-level block). A top-level block and everything under it form one group. A template label ("Meetings", "Notes") becomes the group's header once, instead of appearing in every child's breadcrumb.
2. **Render.** A group renders as `## <top text>` followed by one `- <text>` line per descendant, indented two spaces per breadcrumb level below the top. Each chunk starts with the page title on its own line. Within a group, lines are ordered by breadcrumb (joined), then uuid; groups by key, then the top block's uuid. This is **not reading order** (the feed has no sibling order; risk 7.2).
3. **Pack.** Groups are packed greedily into chunks of at most `DOCUMENT_CHARS` (1,500, about 512 tokens), splitting only between groups. A flat page, whose top-level blocks are all leaves, therefore becomes one or a few page-level sections. A single short top-level block with no children packs with its neighbours rather than taking a vector of its own.
4. **Split.** A group over 1,500 characters is split the same way at its next breadcrumb level (its direct children's subtrees become the groups), recursively. Each sub-chunk starts with the page title and the crumbs above it (`Page > Top > Child`), each crumb cut to 120 characters as today. This is where the "group by direct parent" idea from the cost design applies **(graft)**: only for subtrees too large for one chunk, so short parents don't each take a vector.
5. **Cut.** A single block whose own line is over the limit is cut to fit, as `documentText` does today.
6. **Members.** Each chunk records its member uuids (every block whose line it contains). A block is a member of exactly one chunk, even when crumbs repeat in split chunks.
7. **Hash.** Each chunk's hash is SHA-256 of its rendered text (base64url), as for blocks.

Two top-level blocks with identical text on one page share a group. That is harmless to meaning; the spec states it so a test can pin it.

**Grouping happens in the connector, not in patch 0014 (panel).** The feed already carries page, breadcrumb and text, which is all a section needs except sibling order. Moving grouping into the patch would mean the server re-lists whole sections on any child edit (the feed would need to know section boundaries and the 1,500-character packing), an upstream maintenance cost on every bump, and a second copy of the Private rule. Sibling order is the one thing only the server has; adding `order` to the feed is a follow-up if the eval shows reading order matters (10).

### 3.2 Storage: migration 0010 (panel, with a graft and calls)

`connector/migrations/0010_semantic_sections.sql`:

- **`semantic_sections`** `(vector_id TEXT PRIMARY KEY, graph_id TEXT NOT NULL, page_uuid TEXT NOT NULL, ordinal INTEGER NOT NULL, hash TEXT NOT NULL, members INTEGER NOT NULL, words INTEGER NOT NULL)`, with an index on `(graph_id, page_uuid)`. The vector id is `sha256(graphId:s:pageUuid:ordinal)`, 24 bytes, base64url (32 characters, under Vectorize's 64-byte limit). The `:s:` keeps it apart from block ids. `members` and `words` let search report `section-blocks` and weight short sections without reading every member (3.5) **(call)**.
- **`semantic_dirty`** `(graph_id, page_uuid, refused TEXT, PRIMARY KEY (graph_id, page_uuid))`: pages whose sections must be rebuilt. `refused` is null, or the reason a page was refused (3.4).
- **`semantic_retired_vectors`** `(vector_id TEXT PRIMARY KEY, graph_id TEXT NOT NULL)`, with an index on `(graph_id)`, filled by `INSERT INTO semantic_retired_vectors SELECT vector_id, graph_id FROM semantic_blocks` **(graft, from the safety design)**. It records every block-level vector that exists in Vectorize, independently of the block rows, which the feed will keep rewriting and deleting during the rebuild. A retired id leaves this table only in the same D1 batch that follows its `deleteByIds`. When the table is empty for a graph, every block vector is provably gone.
- **`semantic_blocks`** gains `section_vector_id TEXT` (null until the page's sections are built), an index on `(graph_id, section_vector_id)` and an index on `(graph_id, page_uuid)`. `vector_id` stays the primary key and keeps its formula, but for new rows it is only a row key: no vector is written under it.
- **`semantic_state`** gains `vectors INTEGER NOT NULL DEFAULT 0`, `embeds_day TEXT` and `embeds_today INTEGER NOT NULL DEFAULT 0`. The migration sets `vectors` to the graph's retired count (one scan of about 9.3k rows, once). Triggers keep it exact: +1 on a `semantic_sections` or `semantic_retired_vectors` insert, −1 on a delete. Unlike `blocks`, `vectors` counts what is in Vectorize.
- Every `semantic_state` row is reset to `restart()`'s values (epoch, t, pending_t, cursor and last_uuid null, status `building`, error null), which forces a full listing.

**Why a retired table instead of the panel's `legacy` column (call).** The panel marked old rows `legacy = 1` (a column default, so no block rows written) and counted vectors with triggers on legacy flips. The retired table does the same job with less to get wrong: the vector counter needs triggers on two tables of inserts and deletes only, never on an update of a flag; a legacy id survives a block row being deleted by a 410 restart or an orphan pass; and "is this vector id still a block vector?" is one primary-key lookup. The cost is about 9.3k rows written by the migration (9% of one day's 100k cap, once), against about 9.3k flips the panel would have written during the rebuild. Open question 11.3.

`orphans()` changes: a disconnected graph's Vectorize ids now come from `semantic_sections` and `semantic_retired_vectors` (both through `(graph_id)`-led indexes, reached from the few state rows as today); its `semantic_blocks` and `semantic_dirty` rows are deleted without a Vectorize call. The state row is dropped only once none of the four tables has a row for the graph. *As built (review round 2):* the first `orphans()` run after a disconnect marks the graph's state with `ORPHANED_ERROR` and resets it to a full listing, in the same batch that deletes its block and dirty rows. A marked graph is cleared to its last section and retired vector even when it is connected again within the orphan window, and the indexer skips it meanwhile; once nothing is left, the mark is cleared and the next run lists the graph in full and rebuilds it. Without the mark, a graph reconnected within the window resumed from its old position with its block rows gone, read `ready`, and stranded its remaining vectors. The three state statements add 5 rows read to each run's orphan check (14 rather than 9 with one graph).

### 3.3 Indexer: feed step (panel)

`PAGE_SIZE` stays 50 and `PAGES_PER_RUN` 2. A feed page **no longer embeds anything**. For each page of the feed:

1. Upsert block rows whose hash, page or tags changed (as today), delete removed, private and out-of-range rows (as today).
2. Insert a `semantic_dirty` row for every page whose member set or member text changed: the page of each upserted row whose hash changed, a moved row's old and new page, each deleted row's page, and every page holding a row whose `vector_id` is in `semantic_retired_vectors` (so every page is rebuilt once after the migration). A row whose only change is its tags does not dirty its page, because tags are not in section text; a row that becomes private is deleted, which does. Re-marking a refused page clears `refused` only when a row left it (moved away or deleted): an edit or an added row can't bring it under `SECTION_PAGE_ROWS`, so it stays refused and its rows are not read again (review round 1). A moved row's `section_vector_id` is cleared in the same batch, because it names a section of the page it left: otherwise deleting the block later, before its new page is sectioned (a refused page, or a step stopped by the per-run limit or the budget), would delete the old page's section and leave that page unrebuilt.
3. **Eager delete on privatisation and removal (graft, from the safety design).** For every row deleted because it became private, was removed (hidden, recycled, deleted) or fell out of range, the step collects its `section_vector_id` and its own `vector_id` if that is retired. It calls `deleteByIds` on those ids **before** the D1 commit, and the commit deletes the matching `semantic_sections` and `semantic_retired_vectors` rows. A section that held the now-private text is therefore gone from Vectorize before the cursor moves, not minutes later when the section step re-embeds the page. The page's other blocks are unsearchable by meaning until then (they are still found by title), and the section's hash row is gone, so the section step embeds it afresh.

The panel argued that composing sections only from rows already keeps private text out of the *text*; the eager delete closes the remaining window in which the *old vector* still answers queries about the private text and returns a public sibling. It costs nothing when nothing becomes private.

*As built (review round 3):* a moved row's old `section_vector_id` is deleted the same way, before the commit clears it. Otherwise a block moved away and then made private before its old page was rebuilt (budget spent, per-run limits, a failing embed) left the old section, still holding its text, in Vectorize: the later delete found a null section id. The old page is dirty anyway, so the cost is that its section is embedded again when it is rebuilt, even where its text did not change (a top-level block with the same text as another left it).

### 3.4 Indexer: section step (panel, with grafts)

After the feed pages, a run does a section step for a graph only when its full listing has completed (`state.t` is not null). Otherwise a full rebuild would re-embed the same page once per feed page, because uuid order spreads a page's blocks across many feed pages.

The step takes up to `SECTION_PAGES_PER_RUN` = 10 dirty pages (where `refused` is null) for the graph and, for each:

1. Reads the page's rows (`(graph_id, page_uuid)` index) and its `semantic_sections` rows.
2. **Refuses an oversized page (graft, from the safety design).** A page with more than `SECTION_PAGE_ROWS` = 3,000 rows is not sectioned: its dirty row gets `refused = 'page has N indexed blocks; the limit is 3,000'`, its retired and section vectors are deleted, and it stops blocking `ready` (below). `semantic_index_status` names the count of refused pages, and the `error` text says what to do. The limit keeps one page's read and hashing inside a run's CPU and D1 budget. Plan step 0 reports the largest page, so the owner knows before shipping whether any page is affected (open question 11.4). *As built (review round 2):* the page's rows are read with `LIMIT SECTION_PAGE_ROWS + 1`, so a refused page costs at most 3,001 rows a read, and the reason reads `page has more than 3,000 indexed blocks; the limit is 3,000`. *As built (review round 3):* the refusal deletes every retired vector of the page, not only those among the rows read: while the graph has any retired row, one more statement reads the page's retired ids through `semantic_blocks_graph_page` (once per refusal). Before, a page of more than 3,001 pre-0010 rows kept the rest of its retired vectors, which still answered search with old text and counted against the cap. The status shows what to do as `refused-page` (one refused page's id, its reason and "split the page, or tag part of it #private"), not as `error`, so a refused page does not make the graph read as failing.
3. Builds the chunks and hashes them.
4. Embeds only the chunks whose hash differs from the stored row at that ordinal, at most `SECTION_EMBEDS_PER_RUN` = 50 per run across pages, in one Workers AI call. A page that would go over waits for the next run, whole. Hash-gating also makes a 410 restart cheap **(graft, from the cost design)**: a full relisting dirties only pages whose rows changed, and their unchanged chunks embed nothing.
5. **Daily neuron guard (graft, from the safety design).** Before the call, if `sum(embeds_today)` for today (UTC) across graphs plus the chunks to embed exceeds `DAILY_EMBED_CHUNKS` = 4,000, the step stops for the day and the graph reports `building` with error `daily embedding budget reached; continues after 00:00 UTC`. 4,000 chunks of at most about 375 tokens is at most 1.5M tokens, about 2,760 neurons (28% of the 10k daily allowance, per the 2026-11-04 spec's 1,841 neurons per million tokens), and covers the whole rebuild (5.3) in one day. `embeds_today` is updated in the same D1 batch as the sections.
6. **Cap check.** Before an upsert that adds ordinals, `sum(vectors)` across graphs, plus the added ordinals, minus the page's retired ids about to be deleted, is compared with `maxVectors`. Over it, the graph goes `full` as today. During the migration a page that held block vectors deletes them and adds fewer sections, so it lowers the total; a page created after the migration has no retired rows and only adds. *As built (review round 3):* a page over the cap is skipped, not the end of the step: later pages are still taken, since one that deletes retired vectors or drops ordinals frees room, and the graph reads `full` (with the first skipped page's error) only while a skipped page stays dirty. Before, the step stopped at the first such page, and as dirty pages are taken in page uuid order, a new page sorting before the pages still holding retired vectors kept the graph `full` for good.
7. Upserts the changed chunks' vectors, then deletes the ordinals past the new chunk count and the page's retired ids (Vectorize, before D1).
8. In one D1 batch: upserts changed `semantic_sections` rows, deletes dropped ordinals, sets `section_vector_id` on members whose chunk changed, and on the members of an unchanged chunk whose membership changed (a top-level block with the same text as another joined or left it, so the text and hash did not change; that chunk's `members` and `words` are rewritten and it is not embedded), deletes the page's retired rows and its dirty row, and updates `embeds_today`.

**Status.** `ready` needs `t` set, the cursor null **and** no dirty row with `refused` null for the graph (one indexed `EXISTS`, 1 row read). Every path that sets `ready` today goes through this check; a test pins each (risk 7.7). Errors in the section step go through the existing `BindingError` / `SyncError` catch in `runIndexer` (`docs/solutions/semantic/a-new-error-type-needs-every-catch-that-names-error-classes.md`).

**Per-run member cap, not per-parent reads (call).** The cost design re-read only the affected parent's rows. That doesn't fit page-level packing: one child's edit can change its group's length and so the packing of every later group on the page. The page read is bounded by `SECTION_PAGE_ROWS` and by 10 pages a run instead.

### 3.5 Mapping a hit back to a block (panel)

**Lookup.** `store.blocksFor(graphId, vectorIds, uuids)` reads, in one statement, the rows where:

- `section_vector_id IN vectorIds` (a section hit), or
- `vector_id IN vectorIds AND vector_id IN (SELECT vector_id FROM semantic_retired_vectors)` (a block vector not yet replaced, only during the rebuild), or
- `block_uuid IN uuids` (keyword hits),

all within one graph. A row whose block vector is retired and whose page's section is also live cannot be returned for both, because the page step deletes the retired id from Vectorize and D1 in the step that sets `section_vector_id` (a test pins it).

**Picking a member.** A section hit maps to one block through a pure function, `pickMember(query, members, tag)` in `ranking.ts`:

- With `tag`, only members carrying that tag can be picked. A section with no such member is dropped from the semantic leg, as an untagged block is today.
- Otherwise it picks the member with the most query content words (`contentWords`, as the ranking already uses) in its text, then in its breadcrumb. Ties go to the shallowest member (shortest breadcrumb), then the longest text, then uuid.

The hit has the same shape as today: the picked block's uuid, page, breadcrumb and text, and the section's raw similarity and semantic rank. A section id with no member rows is a stale vector id and is dropped before the signals call and every strict endpoint, as now (`docs/solutions/semantic/stale-vector-ids-must-not-reach-strict-endpoints.md`).

**Ranking signals stay per block.** Picked uuids feed RRF, the one signals request (still at most `SIGNALS_LIMIT` 100), recency, importance and the demotion rules unchanged. The picked block's edit date and reference count stand for the section. A keyword hit on a block whose section is also a semantic hit fuses as today only if the pick chose that block; otherwise the two are separate hits (the keyword leg is about titles, so this is the common case already).

**Short weighting.** `SHORT_BLOCK_WEIGHT` applies to the *section's* word count (`semantic_sections.words`) instead of the block's, so only a section that is a single short block is demoted **(panel)**. The constant is kept. Retired block vectors during the rebuild keep the old per-block rule.

**`suggest_links` `related`.** Maps vector id to page through the same lookup (section rows carry `page_uuid`, so it reads the sections table first and falls back to `blocksFor` for retired ids). The pages it returns, and their shape, are unchanged.

### 3.6 Rebuild and the vector id switch (panel)

1. Deploy runs migration 0010 (3.2). Every graph is reset and `building`; every existing vector is recorded as retired. Search keeps working: retired ids still resolve to their blocks.
2. The full listing runs at 2 feed pages a run: 9,253 blocks in 186 feed pages, about 93 runs (roughly 1.5 hours). It embeds nothing. Each page's rows are rewritten only where the hash changed (none, unless something changed meanwhile), and every page with a retired row is marked dirty.
3. When `t` is set, the section step drains dirty pages: 10 pages or 50 chunks a run. Each page's block vectors are deleted as its sections are written, so search moves page by page from blocks to sections and never goes keyword-only.
4. The graph reads `ready` when no unrefused dirty row is left. `semantic_retired_vectors` is then empty for the graph unless a page was refused (whose retired ids step 2 of 3.4 already deleted), which a test asserts.

The Vectorize index (`logseq-connector-blocks`, 384 dimensions, cosine) is reused: the model does not change, and `checkDimensions` still guards it. No new index and no Terraform change. The index's name no longer describes its content; renaming it would need a new index, so it is left (10).

### 3.7 Evaluation

`connector/test/fixtures/semantic-eval.json` and the fake embedder are rerun against section embeddings. The fixture's pages are small, so most become one section; the build adds at least two cases where a label parent's children answer the question (the "Meetings > decision" shape) and one flat page, with example data only. The baseline numbers in 2 are re-recorded, and the PR justifies each move rather than lowering the floor silently (`docs/solutions/testing/new-eval-cases-can-move-the-old-baseline.md`, `docs/solutions/semantic/rank-factors-must-be-sized-against-rrf-compression.md`). The fake embedder is lexical, so it can show the mapping and ranking are right but not that real embeddings got better; that is checked on the live graph after rollout (9).

*As built:* the fixture gains a `sections` group of three questions, all example data: two answered only by a child of a short label parent ("Meetings" on a book-club page, "Minutes" on a committee page) and one answered by a leaf of a flat page (a hardware-store list). Each reaches rank 1. The twelve old questions and the memory questions rank exactly as they did on `5c14c93`: the eval prints the same table on that commit's code and on HEAD, line for line, so the recorded baseline in 2 and the floors are unchanged (the move in recall that `pickMember` alone caused, 1.00 to 0.58, is the one covered by the search-time member embedding under 5.3 and 11.1). The new group has its own baseline and floor, keyword recall@5 and MRR 0.00 and hybrid 1.00 and 1.00, and the eval test checks that the section numbers equal that baseline, meet the floor and reach each question's top. Keyword search scores 0.00 on these because the expected blocks' own titles do not contain the question. As before, the fake embedder is lexical, so this shows the mapping and ranking, not that real embeddings improved.

### 3.8 Options compared (brief: options 1, 3, 4 and hybrids)

Growth figures assume about 100 new blocks a day **(brief)**; the 70% alert fires at 9,115 vectors (3.5M dimensions).

| Option | Vectors after | Growth a day | Days to 13,000 | Recall cost |
|---|---|---|---|---|
| Today | 9,253 | ~100 | ~37 | none |
| 1. Skip label blocks (≤2 content words, with children) | ≥ 6,480 (removes at most the ~30% label blocks, ~2.8k; fewer if some labels have 3+ words) | ~70 | ≤ ~93 | small: labels' text is in each child's breadcrumb |
| 3. Sections (this design) | ~2,500–3,500, **a guess until step 0** (5.1) | ~20–35 | ~270–525 | hit is a section's best block, not always the exact block |
| 4. Age out old journal blocks | unknown (journal share not measured) | ~100 minus aged-out | depends on age limit | loses "what did we decide back then", which relevance mode exists for |
| 1 + 3 | same as 3 | same as 3 | same as 3 | sections already fold labels in once; nothing gained |
| 3 + 4 | below 3 | below 3 | longer | same loss as 4; not needed at 3's headroom |

(The panel wrote that option 1 buys "roughly 4 more weeks". The arithmetic above gives up to about 13 weeks to the cap, but the 70% alert would fire again after about (9,115 − 6,480) / 70 ≈ 38 days. Either way it is a short reprieve.)

**Recommendation: option 3, sections.** It is the only option that brings the count well under the alert line and changes the growth rate, and it loses no content from recall. Option 4 stays available later as a cap on growth if sections turn out to be fewer than hoped.

## 4. Tool contract

No tools are added and no arguments change.

**`semantic_search`.** The output shape is unchanged (uuid, resource, page, page-id, breadcrumb, text, score, found-by, similarity, semantic-rank, keyword-rank, and the memory fields). What changes:

- `similarity` and `semantic-rank` belong to the **section** that matched: a page's top-level block and its subtree, or several short top-level blocks packed together.
- The `uuid` is the block in that section with the most of the query's words; ties go to the shallowest block. With `tag`, the picked block carries the tag.
- One added field, `section-blocks` (integer), only when the matched section holds more than one block **(graft, from the cost design: keeps responses small)**. It tells Claude the hit stands for a group.
- The "one- and two-word blocks rank lower by meaning" sentence becomes "sections of one short block rank lower by meaning". *As built (review round 2):* once search re-ranked a section's members by their own similarity (11.1), weighing each by its section's words let a one-word label with children outrank the child that answers. A member scored at its own similarity is weighed by its own words again (the old block rule); only a hit past the re-rank limit, at its section's similarity, is weighed by the section's words. The text says "short blocks rank lower by meaning".
- Memory-mode signals stay those of the picked block.

**`suggest_links` (`related: true`).** Output unchanged. The text says it queries "index sections" where it now says blocks, and "its best section's similarity".

**`semantic_index_status`.** Existing fields keep their meaning (`indexed-blocks` is still indexed blocks; `index.vectors` is still Vectorize's own count). Added **(call: the panel's `vectors` name is already taken by `index.vectors`)**:

- `indexed-sections`: the graph's sections stored (from `semantic_state.vectors` once the retired ids are gone; during the rebuild it counts both, and the text says so);
- `pending-pages`: pages waiting to be re-embedded, read with `LIMIT 101` and shown as `"more than 100"` past that;
- `refused-pages`: pages too large to section (3.4), 0 normally;
- `refused-page` (as built, review round 2): present only when `refused-pages` is above 0, one refused page's `page-id` and its `reason` with what to do;
- `index.stored-vectors`: `sum(vectors)`, the number the cap counts, beside the existing `stored-blocks`.

The description says status stays `building` until `pending-pages` is 0, and that `max-vectors` counts sections.

**`get_sync_status`.** Its `semantic` part shares `statusFields` (status.ts); `ready` now also means no pending pages. The text says so; no field changes.

**Also:** `SEMANTIC_HELP` in `connector_help` (the sentences above, plus "Blocks tagged #private are never indexed" extended to "and never appear in a section"); `tools-manifest.json` via `npm --prefix connector run update:manifest`; README 11.8 (how search works and what a hit stands for) and 11.11 (vectors are sections, the measured estimate, how `maxVectors` and the 5M dimensions relate, the rebuild after upgrading, `DAILY_EMBED_CHUNKS`, refused pages); the README line "runs on Free for graphs up to about 13,000 indexed blocks" is restated in sections with the block equivalent from step 0. The counts in tool text come from the constants, not hand-typed (`docs/solutions/connector/count-claims-in-tool-text-must-come-from-the-implementation.md`).

**Logseq skill note (PR body).** A semantic hit is the best block of a matched section; `section-blocks` says how many blocks the section holds. For neighbouring context, call `get_page_outline` on its page rather than chaining semantic searches. During the one-off rebuild, `semantic_index_status` reads `building` with `pending-pages`; search works throughout.

## 5. Cost on the Free plan

The live counts come from the brief and from `semantic_index_status` (2). Section counts are an assumption until plan step 0 measures them.

### 5.1 Vectors and headroom

**Estimate (unmeasured).** The panel estimated 2,500–3,500 sections (27–38% of 9,253), from the brief's samples: about 30% of blocks are repeated template labels, which fold into their children's section, and 22% have one or two content words, which mostly pack with neighbours. That is 0.96–1.34M dimensions, 19–27% of 5M. Growth should be about 20–35 vectors a day: a day's ~100 blocks land on a few pages (the day's journal and the pages it touches) and each page packs into 1–3 sections. That gives about 270–525 days to 13,000, and 160–330 days to the 70% alert. These are the panel's figures, not a count.

**Measurement (plan step 0, read-only) (graft).** A script reads the graph's rows from D1 (`SELECT page_uuid, page_title, breadcrumb, text FROM semantic_blocks WHERE graph_id = ?`, about 9.3k rows read, once) and runs `sections.ts` over them, printing only counts: sections, sections per page (max, p95), the largest page's row count, and the share of chunks that were split or cut. No text leaves D1. It uses the real packing code, so the number is what the indexer will build. **Stop line:** if the measured count is over 6,500 (half the cap, 50% of today's growth room), the build stops and the spec comes back for a decision before migration 0010 ships. The numbers go into README 11.11 and replace the range in this section.

*As built:* the script is `scripts/measure-sections.mjs`. It reads `semantic_blocks` through the D1 REST query API (needs `CLOUDFLARE_API_TOKEN` with D1 read, `CLOUDFLARE_ACCOUNT_ID` and `CONNECTOR_D1_DATABASE_ID`; exits 2 naming any that is missing), pages each graph's rows by the `(graph_id, block_uuid)` unique index rather than `OFFSET`, and prints counts only, with graphs labelled "graph 1", "graph 2" by descending row count, never an id, title or text. It exits 1 when the total is over 6,500. It was not run in the build environment, which has no D1 credentials, so the measured count, the largest page and the split share are still unrecorded: the range above is still the panel's estimate, and the stop line is unchecked until the owner runs the script. README 11.11 says the same, and gets the measured figures once they exist.

*Estimate by a second route (2026-12-18, read-only, not the D1 run).* With no D1 credentials in the session either, every page of the owner's main graph was read through the connector (`list_pages`, then `get_page_outline` with `uuids: true` and `properties: none`, about 830 requests), each outline was parsed into rows (page title, ancestors' text, own text; blank blocks dropped) and the real `buildSections` was run over them. Counts only:

- 773 pages, 401 with content blocks; 11,614 rows (the index held 10,580 that day, so the outline shows about 10% more than the feed indexes, and the section count is if anything overstated).
- **1,629 sections**, 14% of the rows: a quarter of the 6,500 stop line, and under the panel's 2,500–3,500. At 384 dimensions that is 0.63M of 5M (13%).
- Sections per page: median 1, p95 18, most 136. Members per section: median 6, p90 14, most 57; 292 sections hold one block.
- Largest page 843 rows; 2 pages over 500; **none near `SECTION_PAGE_ROWS`**, so no page would be refused (11.4).
- 66.7% of sections come from a split group and 1.4% (23) are cut.
- Section text is 1.30M characters in all, against 2.23M for the per-block documents: the crumbs written once per section instead of once per block are the saving.
- Of the rows, 24% have one or two words (16% are such labels with children) and 20% repeat a text found five or more times.

This is not the D1 count plan step 0 asks for: the rows come from the outline, not from `semantic_blocks`, so text differs in small ways (resolved links, the 10% of blocks the feed leaves out). The margin under the stop line is fourfold, so the difference cannot carry the total over it. The D1 run stays the owner's to do for the record.

### 5.2 Per cron run

| Part | Rows read | Rows written | Neurons |
|---|---|---|---|
| Feed (unchanged) | ≤ ~100 lookups + in-range rows, as today | changed rows only, + 1 dirty insert per touched page | 0 (was up to 50 blocks) |
| Section step, nothing dirty | 1 (dirty select) | 0 | 0 |
| Section step, busy | ≤ 10 dirty rows + the members of those pages (a journal page 20–60, a large page a few hundred, at most 3,000) + their section rows + 1 EXISTS + 1 `sum(embeds_today)` | changed chunk rows, changed members' `section_vector_id`, retired and dirty deletes, 1 state | ≤ 1 call of ≤ 50 chunks, ≤ ~19k tokens, ≤ ~35 neurons |

Idle runs add one indexed read: 1,440 rows a day. Workers requests don't change (the cron already runs every minute).

### 5.3 Per day, steady state

About 100 changed blocks on about 15–25 pages: about 25–75 chunk embeddings (under 30 neurons; today's per-block embedding of the same edits is similar), and about 2–5k extra rows read for page re-reads. Queries: `blocksFor` now reads the members of up to 50 matched sections, about 250–1,000 rows per `semantic_search` instead of about 50 (the `(graph_id, section_vector_id)` index keeps it to those rows). *Corrected (2026-12-18):* as first built it did not: the one statement ORed its three `IN` conditions, so SQLite scanned every block row of the graph on each search (1,060 rows read with 904 stored, in the test pool). `blocksFor` is now a UNION of the three row-key lookups, each on its own index, and a test meters it (322 rows read for 50 vector ids and 50 uuids, the same at 304 and 904 stored rows). At about 50 queries a day that is under 50k rows, 1% of the 5M daily reads. `suggest_links` `related` reads ≤ 20 section rows by primary key.

**Search-time member embedding (as built, commit 10d0765; kept by the owner on 2026-12-18, see 11.1).** `semantic_search` also embeds the block documents of its nearest sections, up to `MEMBER_EMBEDS_PER_SEARCH` = 50 blocks and `MEMBER_EMBED_CHARS` = 20,000 characters, in one call per search. At most that is about 5,000 tokens, about 9 neurons (1,841 per million tokens); a typical search over a few multi-block sections is about 1–3k characters, under 1–2 neurons. The query alone was about 0.2 neurons. These embeddings are not counted in `embeds_today`, so `DAILY_EMBED_CHUNKS` does not bound them: at 50 searches a day the worst case is about 460 neurons (4.6% of the 10k allowance), which with a rebuild day's 2,760 still leaves over 6,500. A day of several hundred searches at the maximum would take thousands, and once the allowance is spent both searching and indexing fail until 00:00 UTC.

### 5.4 One-off migration and rebuild

- Migration 0010: about 9.3k rows written (`semantic_retired_vectors`), about 9.3k read (the copy and the count), plus the state rows.
- Full listing: 186 feed pages over about 93 runs; block rows rewritten only where the hash changed (expected near 0); about 1–2k dirty inserts (one per page).
- Section step: about 9.3k `section_vector_id` writes, about 3k section rows, about 9.3k retired deletes, about 1–2k dirty deletes: about 23–25k rows written in all, plus the migration's 9.3k, so about 33k over the rebuild. That is a third of one day's 100k cap; it can run in one day, and the build should not run alongside another bulk write.
- Neurons: sections embed each block's text once, with crumbs written once per section instead of once per block: about 0.3M tokens, about 550 neurons, once (today's per-block documents are about 370k tokens, ~680 neurons). Well inside `DAILY_EMBED_CHUNKS`.
- Vectorize: about 9,253 deletes and about 3k upserts, spread over the drain. Stored dimensions only fall.

*Corrected (2026-12-18): the figures above undercount rows written about threefold.* D1 bills each index entry as a row written. Measured on the test pool's D1 (`rows_written`):

- **Migration 0010: 5 rows a stored block**, not 1: the retired copy writes 3 (the row, its primary-key index and the `graph_id` index), and each of the two new indexes on `semantic_blocks` writes 1. `semantic-migration.test.ts` pins both. For the 10,580 blocks stored on 2026-12-18 that is about 53k rows in the one deploy.
- **Drain: 4 to 5 rows a block** (the retired row and the `section_vector_id` update, with their indexes), pinned by `semantic.test.ts` (91 rows for a 20-block page, 296 for a 60-block page, listing and state saves included): about 53k at 5 a block, plus about 4 a section and 4 a page.
- **Total about 110k, over one day's 100k cap** if the migration and the drain bill to the same UTC day, before any normal traffic. Going over stops sign-ins and graph tokens until 00:00 UTC.

**Daily block-write budget (as built, LC-146).** The section step counts the block rows it writes (a block's section id set, a retired row deleted) in `semantic_state.blocks_today`, beside `embeds_today`, and stops for the day at `DAILY_SECTION_BLOCKS` = 4,000 across graphs with status `building` and `daily section write budget reached; continues after 00:00 UTC`. A page that writes no block row (an edit inside a built section) is never held. So a day's section writes are about 20k rows: the deploy day is about 53k + 20k, and the rebuild of 10,580 blocks takes three UTC days instead of one, with search answering from the old block vectors for pages still waiting. The deploy no longer needs a time window.

**The budget is a setting (owner, 2026-12-19).** `connector.semanticSearch.dailySectionBlocks` in `config/settings.json` (rendered as the var `SEMANTIC_DAILY_SECTION_BLOCKS`; `DAILY_SECTION_BLOCKS` is the default when it is left out) lets the owner pace a rebuild. 0 pauses it: no page that writes a block row is taken, the graph reads `building` with `section writes are paused: …`, search answers from the retired vectors, and an edit inside a built section still goes through. Any number above 0 works, because a page that alone passes the budget is taken as the day's first. Without that rule a page being rebuilt with more than 2,000 rows (up to 6,000 block rows for a 3,000-row page) would never have fitted the 4,000 default. `semantic_index_status` shows the number in use as `index.daily-section-blocks`.

Neurons, with the count above: 1.30M characters is about 325k tokens, about 600 neurons for the whole rebuild, as estimated.

### 5.5 CPU

The front Worker's 10 ms CPU applies to requests, not to the cron. A section step's CPU is rendering and hashing at most 10 pages (≤ 3,000 rows each); SHA-256 through `crypto.subtle` is mostly off the JS thread. The 3,000-row fixture test (8) measures one page step's wall time.

## 6. Safety

**Private content never reaches a section.** Section text is assembled only from `semantic_blocks` rows, and the indexer never stores a row whose feed tags include `private` (unchanged). The feed's tags include those of every ancestor and the page, so a private child, everything under a private block and everything on a private page never reach a row. Breadcrumbs carry only ancestors' text, and an ancestor tagged private makes its descendants private, so private text can't enter through a crumb either.

**Hidden and recycled blocks** are not feed blocks (`hidden?` covers `hide?` and `deleted-at` on the block and its parents, read in 2), so they come back under `removed` and their rows are deleted.

**The window after a block becomes private, hidden or recycled** is closed by the eager delete (3.3): its section vector and any retired block vector are deleted before the feed commit, so no vector built from that text answers a query after the cursor moves past the change. Until the section step rebuilds the page, its other blocks are found only by title.

**Stale ids.** A section id with no member rows (deleted moments ago; Vectorize mutations are asynchronous) is dropped before the signals request and strict endpoints. A retired id resolves only while it is in `semantic_retired_vectors`.

**No silent success.** A refused page and the daily budget are reported in `semantic_index_status` and `error`, never treated as indexed. `ready` means every page is embedded.

**No graph names, page uuids or block text** appear in this spec, the tests (example data only) or the step-0 output.

## 7. Risks

1. **Unmeasured section count.** The 2.5–3.5k range is the panel's estimate from the brief's shares. Step 0 measures it with a stop line (5.1).
2. **Reading order is lost.** Sections are in group-key and uuid order. Embedding quality may drop a little on narrative pages. Adding `order` to patch 0014 is the fallback if the live check (9) shows it.
3. **Identical top-level text** shares a group (3.1). Harmless to meaning; pinned by a test. Renaming a top-level block re-lists its subtree (`:block/title` is in `feed-subtree-attrs`), so the page is re-dirtied.
4. **Large pages.** Bounded by `SECTION_PAGE_ROWS`; a refused page loses semantic search (title search still works). Step 0 shows whether any page is affected.
5. **Hit precision.** When the query shares no words with any member, `pickMember` returns the shallowest block, which can be less exact than today's block hit. The tool text and skill note say a hit stands for its section.
6. **Ranking drift.** `SHORT_BLOCK_WEIGHT`, RRF ranks and recency now act on sections and picked blocks; the eval baseline moves and is re-recorded deliberately (3.7).
7. **Status semantics.** A graph could read `ready` with pages pending if a code path skips the EXISTS check. Each `ready` path has a test.
8. **Counter drift.** `vectors` must stay exact across section upserts that replace an ordinal (no trigger fires on update, which is right), dropped ordinals and retired deletes. The migration test checks it against counts after each kind of write.
9. **Rebuild writes.** About 33k rows written over the rebuild (5.4); a third of a day's cap. If it starts late in a UTC day it can run across midnight, which is fine.

## 8. Testing

Everything runs in the real connector test pool (vitest with `@cloudflare/vitest-pool-workers`): real D1 with all migrations applied in order, the fake embedder and Vectorize from `test/semantic-fakes.ts`, and feed pages served by the existing fake sync fetch. Each regression test is first seen to fail on HEAD, and the failure is quoted in the PR.

1. **`sections.ts`:** a label parent with children makes one section with the label once; a flat page of leaves packs into one page-level section; a subtree over 1,500 characters splits at the next breadcrumb level with crumbs as prefix; an over-long single block is cut; two top-level blocks with identical text share a group; each block is a member of exactly one chunk; hashes are deterministic; editing one group changes only the hashes of chunks whose content moved.
2. **Indexer:**
   - one edited child dirties only its page, and the next run embeds only chunks whose hash changed. The test asserts the embedder's input texts and reads `rows_read` and `rows_written` from each D1 result's meta, against 5.2's figures;
   - a child that becomes `#private`, a hidden block and a recycled block: the eager delete removes the section vector before the commit (the fake index is checked between the Vectorize call and the D1 batch by failing the batch), and the re-embedded section text (the embedder's input string, not a row) does not contain the block's text;
   - a full listing embeds nothing until `t` is set, then drains at most 10 pages and 50 chunks a run;
   - `status` stays `building` until no unrefused page is dirty, on every path that can set `ready`;
   - the cap check uses `sum(vectors)`; `DAILY_EMBED_CHUNKS` stops the step and reports it;
   - a 3,000-row page is sectioned and a 3,001-row page is refused with its reason, and stops blocking `ready`;
   - a 410 restart over unchanged rows embeds nothing.
3. **Migration:** seed 0008-era rows and vectors, apply 0010, then check that state resets, every vector id is retired, `vectors` equals the retired count, and the triggers keep `vectors` exact through section inserts, replacements, dropped ordinals and retired deletes. Mid-rebuild, `semantic_search` resolves a retired id to its block and a section id to its picked member, never both for one block. After the drain, `semantic_retired_vectors` is empty and every old id was passed to `deleteByIds`. `orphans()` deletes a disconnected graph's section and retired ids and then its state.
4. **`semantic_search` and `suggest_links`:** `pickMember` picks by query words, then breadcrumb, then shallowest, with decoys for each rule; the tag filter drops a section with no tagged member; `section-blocks` appears only above 1; a stale section id never reaches the signals request; memory mode uses the picked block's signals; short weighting uses the section's words; `related` returns the same pages for a fixture graph before and after.
5. **Eval:** rerun, re-record and justify the baseline (3.7).
6. **Gate:** `scripts/check.sh` on HEAD, and `npm --prefix connector run update:manifest` with the manifest check passing. `--upstream` is not needed: `patches/` does not change.

## 9. Rollout and verification

1. **Step 0 (before any code):** run the read-only measurement (5.1) and record sections, the largest page and the split share. Apply the stop line. *As built:* step 0 could not run in the build environment (no D1 credentials), so the build went ahead with the stop line unchecked. The owner runs `node scripts/measure-sections.mjs` before merge; a total over 6,500 sends the spec back for a decision.
2. Build stage by stage (sections, migration and store, indexer, search mapping, contract text), each test-first.
3. Merge deploys (`deploy` workflow), which applies migration 0010 and starts the rebuild. The migration writes about 53k rows that day and the daily block-write budget (5.4) holds the drain to about 20k a day, so the rebuild takes about three days whenever the deploy lands. Avoid another bulk write on the deploy day.
4. Watch `semantic_index_status`: `building` with `pending-pages` falling, `index.stored-vectors` falling, `index.vectors` (Vectorize's own count) following it, then `ready`. Check the usage workflow's D1 and neuron figures for that day against 5.4.
5. On the live graph, compare a handful of the owner's own questions before and after (recorded before the deploy, read-only), with attention to narrative pages (risk 7.2).
6. The PR names the commit its checks ran on and repeats what `scripts/check.sh` skipped.

## 10. Out of scope

- Adding `order` (sibling order) or `parent-id` to patch 0014's feed. A follow-up if reading order proves to matter.
- Ageing out old journals (option 4).
- A new embedding model, a larger model input, or a new Vectorize index (and renaming `logseq-connector-blocks`).
- Per-section ranking signals (a section's newest edit or summed references).
- Raising `maxVectors` or moving to Workers Paid.

## 11. Open questions for the owner

1. **Sections, not blocks, as the unit of meaning.** A hit now stands for its section and names its best block. Is a less exact block uuid acceptable for the recall gained, or should a later step re-embed the top sections' members per query (more neurons per search)?
   *As built (pending the owner's answer):* the approved answer was sections with `pickMember`, but `pickMember` alone dropped the offline eval's hybrid recall@5 from 1.00 to 0.58, so commit 10d0765 took the second option: up to about 9 neurons per search, uncounted by the daily budget (5.3). The owner decides before merge whether to keep it (and whether search embeddings should count against a daily figure) or to go back to `pickMember` alone and recover recall another way. *Decided (owner, 2026-12-18):* keep the search-time member embedding as built. Measured on the owner's graph, a section holds a median of 6 blocks, so a typical search embeds about 50 short block documents, 4 to 5 neurons; a daily count of search embeddings is a follow-up, not part of this change.
2. **The stop line.** Is 6,500 measured sections (half the cap) the right point to stop and rethink, or would you accept more?
3. **Retired table instead of a legacy flag (3.2).** About 9.3k rows written by the migration, in exchange for simpler triggers and an id record that survives row deletes. Agree?
4. **Oversized pages.** Pages over 3,000 indexed blocks are refused and lose meaning search (title search still works). Step 0 will say whether any exist. If one does, is refusing acceptable, or should the build split such pages by group key across runs instead?
5. **Reading order.** Section text is not in reading order. Accept that for now and revisit only if quality on narrative pages drops, or add `order` to patch 0014 in this change?
6. **Eager delete's side effect.** When a block becomes private, its whole section disappears from meaning search until the next section step (usually the next minute, longer when the daily budget or the per-run limit is reached). Acceptable?
7. **`DAILY_EMBED_CHUNKS` = 4,000** (about 28% of the daily neuron allowance at worst). Lower it if other Workers AI use shares the account. As built, searches also embed members outside this budget, up to about 9 neurons each (5.3).
