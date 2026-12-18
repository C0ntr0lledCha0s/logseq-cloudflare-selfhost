-- Section-level embeddings (docs/superpowers/specs/2026-12-03-section-level-semantic-embeddings-design.md,
-- section 3.2). The index stores one vector per section of a page instead of one per block. Block rows
-- stay: semantic_search and suggest_links still answer with block uuids and per-block signals.
--
-- semantic_sections: one row per section vector. vector_id is sha256(graphId:s:pageUuid:ordinal)
-- (src/semantic/document.ts sectionVectorId), hash is the chunk text's hash, so an unchanged chunk is
-- never embedded again. members and words let search report section-blocks and weight short sections
-- without reading every member.
CREATE TABLE semantic_sections (
  vector_id TEXT PRIMARY KEY,
  graph_id TEXT NOT NULL,
  page_uuid TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  hash TEXT NOT NULL,
  members INTEGER NOT NULL,
  words INTEGER NOT NULL
);
CREATE INDEX semantic_sections_graph_page ON semantic_sections (graph_id, page_uuid);

-- semantic_dirty: pages whose sections must be rebuilt. refused is null, or the reason the section
-- step refused the page (too many rows); a refused page no longer holds the graph in 'building'.
CREATE TABLE semantic_dirty (
  graph_id TEXT NOT NULL,
  page_uuid TEXT NOT NULL,
  refused TEXT,
  PRIMARY KEY (graph_id, page_uuid)
);
-- Refused pages only (0 normally), so semantic_index_status counts them without reading the graph's
-- pending rows, which during the rebuild are every page of the graph.
CREATE INDEX semantic_dirty_refused ON semantic_dirty (graph_id) WHERE refused IS NOT NULL;

-- semantic_retired_vectors: every block-level vector still in Vectorize, recorded independently of the
-- block rows (which the feed keeps rewriting and deleting during the rebuild). A retired id leaves this
-- table only in the D1 batch after its deleteByIds, so an empty table for a graph proves every block
-- vector of that graph is gone.
CREATE TABLE semantic_retired_vectors (
  vector_id TEXT PRIMARY KEY,
  graph_id TEXT NOT NULL
);
CREATE INDEX semantic_retired_graph ON semantic_retired_vectors (graph_id);

-- A block's section (null until its page's sections are built). vector_id stays the row key, but no
-- vector is written under it any more. The indexes serve the section lookup in search and the section
-- step's page read.
ALTER TABLE semantic_blocks ADD COLUMN section_vector_id TEXT;
CREATE INDEX semantic_blocks_graph_section ON semantic_blocks (graph_id, section_vector_id);
CREATE INDEX semantic_blocks_graph_page ON semantic_blocks (graph_id, page_uuid);

-- semantic_state.vectors counts what is in Vectorize for the graph (sections plus retired block
-- vectors), kept exact by the triggers below; blocks (0003) stays the block-row count. embeds_day and
-- embeds_today hold the section step's embeddings on one UTC day, for the daily budget.
ALTER TABLE semantic_state ADD COLUMN vectors INTEGER NOT NULL DEFAULT 0;
ALTER TABLE semantic_state ADD COLUMN embeds_day TEXT;
ALTER TABLE semantic_state ADD COLUMN embeds_today INTEGER NOT NULL DEFAULT 0;
-- blocks_today: the block rows the section step wrote on embeds_day (a block's section id set, a
-- retired row deleted), for the daily write budget (DAILY_SECTION_BLOCKS): each costs 2 to 3 rows
-- written with its indexes, so the rebuild below cannot spend a day's 100k rows written on its own.
ALTER TABLE semantic_state ADD COLUMN blocks_today INTEGER NOT NULL DEFAULT 0;

-- Every block vector that exists now is retired, and counted (the one scan of the block rows, once).
INSERT INTO semantic_retired_vectors (vector_id, graph_id) SELECT vector_id, graph_id FROM semantic_blocks;
UPDATE semantic_state
SET vectors = (SELECT count(*) FROM semantic_retired_vectors r WHERE r.graph_id = semantic_state.graph_id);

-- Every graph restarts as the indexer's restart() leaves it, so a full listing marks every page dirty.
UPDATE semantic_state
SET epoch = NULL, t = NULL, pending_t = NULL, cursor = NULL, last_uuid = NULL, status = 'building', error = NULL;

-- The triggers come last. Created before the copy above, they would count each retired row once as it
-- is copied, on top of the count the UPDATE sets (correct only because that UPDATE overwrites it), and
-- write the graph's state row once per block: about 9.3k more rows written. They fire on insert and
-- delete only; an upsert that replaces a section's ordinal fires neither. As in 0003, a row without a
-- state row is refused.
CREATE TRIGGER semantic_sections_count_insert AFTER INSERT ON semantic_sections
BEGIN
  SELECT RAISE(ABORT, 'semantic_sections row without a semantic_state row')
  WHERE NOT EXISTS (SELECT 1 FROM semantic_state WHERE graph_id = NEW.graph_id);
  UPDATE semantic_state SET vectors = vectors + 1 WHERE graph_id = NEW.graph_id;
END;

CREATE TRIGGER semantic_sections_count_delete AFTER DELETE ON semantic_sections
BEGIN
  UPDATE semantic_state SET vectors = vectors - 1 WHERE graph_id = OLD.graph_id;
END;

CREATE TRIGGER semantic_retired_count_insert AFTER INSERT ON semantic_retired_vectors
BEGIN
  SELECT RAISE(ABORT, 'semantic_retired_vectors row without a semantic_state row')
  WHERE NOT EXISTS (SELECT 1 FROM semantic_state WHERE graph_id = NEW.graph_id);
  UPDATE semantic_state SET vectors = vectors + 1 WHERE graph_id = NEW.graph_id;
END;

CREATE TRIGGER semantic_retired_count_delete AFTER DELETE ON semantic_retired_vectors
BEGIN
  UPDATE semantic_state SET vectors = vectors - 1 WHERE graph_id = OLD.graph_id;
END;
