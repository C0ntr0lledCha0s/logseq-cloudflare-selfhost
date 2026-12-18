import { PENDING_PAGES_SHOWN } from "./config";
import type { BlockDocument } from "./document";

export type IndexStatus = "building" | "ready" | "full" | "error" | "skipped-e2ee";

/** The indexer's position for one graph (table semantic_state). */
export interface IndexState {
  graphId: string;
  /** listBlockChanges epoch of the last full listing; null before one starts. */
  epoch: string | null;
  /** Feed position after the last complete listing; null until a full listing completes. */
  t: number | null;
  /** Position the listing in progress started at. */
  pendingT: number | null;
  /** next-cursor of the listing in progress; null between listings. */
  cursor: string | null;
  /** Last block UUID of the full listing in progress, the lower end of the next page's range. */
  lastUuid: string | null;
  status: IndexStatus;
  error: string | null;
  leaseUntil: number;
  indexedAt: string | null;
}

/** A stored block, as semantic_search returns it. */
export interface StoredBlock {
  vectorId: string;
  graphId: string;
  uuid: string;
  pageId: string;
  pageTitle: string;
  breadcrumb: string[];
  text: string;
  tags: string[];
  hash: string;
}

interface StateRow {
  graph_id: string;
  epoch: string | null;
  t: number | null;
  pending_t: number | null;
  cursor: string | null;
  last_uuid: string | null;
  status: IndexStatus;
  error: string | null;
  lease_until: number;
  indexed_at: string | null;
}

interface BlockRow {
  vector_id: string;
  graph_id: string;
  block_uuid: string;
  page_uuid: string;
  page_title: string;
  breadcrumb: string;
  text: string;
  tags: string;
  hash: string;
}

function toState(row: StateRow): IndexState {
  return {
    graphId: row.graph_id,
    epoch: row.epoch,
    t: row.t,
    pendingT: row.pending_t,
    cursor: row.cursor,
    lastUuid: row.last_uuid,
    status: row.status,
    error: row.error,
    leaseUntil: row.lease_until,
    indexedAt: row.indexed_at,
  };
}

function toBlock(row: BlockRow): StoredBlock {
  return {
    vectorId: row.vector_id,
    graphId: row.graph_id,
    uuid: row.block_uuid,
    pageId: row.page_uuid,
    pageTitle: row.page_title,
    breadcrumb: JSON.parse(row.breadcrumb) as string[],
    text: row.text,
    tags: JSON.parse(row.tags) as string[],
    hash: row.hash,
  };
}

/** A fresh graph: nothing listed yet. */
export function initialState(graphId: string): IndexState {
  return {
    graphId,
    epoch: null,
    t: null,
    pendingT: null,
    cursor: null,
    lastUuid: null,
    status: "building",
    error: null,
    leaseUntil: 0,
    indexedAt: null,
  };
}

const BLOCK_COLUMNS = "vector_id, graph_id, block_uuid, page_uuid, page_title, breadcrumb, text, tags, hash";

/** What one feed page changes, written in one D1 batch with the graph's new state. */
export interface PageCommit {
  upserts: BlockDocument[];
  deleteVectorIds: string[];
  /** Pages to mark dirty (their sections are rebuilt); marking a refused page clears its reason. */
  dirty?: string[];
  /** Section and retired vector rows of this graph to delete (their vectors already deleted from Vectorize). */
  deleteSectionIds?: string[];
  deleteRetiredIds?: string[];
  state: IndexState;
}

/** A block row of a page, with the section it is in (null until the page's sections are built). */
export interface PageRow extends StoredBlock {
  sectionVectorId: string | null;
}

/** A stored section (table semantic_sections) of one page. */
export interface StoredSection {
  vectorId: string;
  ordinal: number;
  /** `chunkHash` of the section's text: an unchanged chunk is not embedded again. */
  hash: string;
  members: number;
  words: number;
}

/** What one page's section step writes, in one D1 batch. */
export interface SectionCommit {
  graphId: string;
  pageUuid: string;
  /** New or changed sections (an existing ordinal is replaced in place). */
  upserts: StoredSection[];
  /** Section ids past the page's new chunk count. */
  deleteSectionIds: string[];
  /** The members of each changed section, by block uuid. */
  members: { sectionVectorId: string; uuids: string[] }[];
  /** The page's retired block vector ids, deleted from Vectorize before this commit. */
  deleteRetiredIds: string[];
  /** UTC day (YYYY-MM-DD) and the chunks embedded for this page, added to the graph's embeds_today. */
  day: string;
  embedded: number;
}

/** A graph's section figures for semantic_index_status. */
export interface SectionCounts {
  /** Vectors stored for the graph: sections plus retired block vectors. */
  vectors: number;
  /** Unrefused dirty pages, counted up to `PENDING_PAGES_SHOWN + 1`. */
  pending: number;
  refused: number;
}

/** The semantic_* tables in the connector's D1 database. Every call is one D1 round trip. */
export class SemanticStore {
  constructor(private readonly db: D1Database) {}

  async states(): Promise<IndexState[]> {
    const { results } = await this.db.prepare("SELECT * FROM semantic_state").all<StateRow>();
    return results.map(toState);
  }

  async state(graphId: string): Promise<IndexState | null> {
    const row = await this.db.prepare("SELECT * FROM semantic_state WHERE graph_id = ?").bind(graphId).first<StateRow>();
    return row ? toState(row) : null;
  }

  /**
   * Takes the graph for `LEASE_MS` from `now` unless another run holds it, creating its state on
   * first use. Returns the state, or null when the graph is leased elsewhere.
   */
  async lease(graphId: string, now: number, until: number): Promise<IndexState | null> {
    const fresh = initialState(graphId);
    const row = await this.db
      .prepare(
        `INSERT INTO semantic_state (graph_id, status, lease_until) VALUES (?, ?, ?)
         ON CONFLICT(graph_id) DO UPDATE SET lease_until = excluded.lease_until
         WHERE semantic_state.lease_until <= ?
         RETURNING *`,
      )
      .bind(graphId, fresh.status, until, now)
      .first<StateRow>();
    return row ? toState(row) : null;
  }

  /**
   * Stored rows for these block UUIDs, and the rows in the UUID range (lo, hi] when given. Both use
   * the (graph_id, block_uuid) index, so a run reads only the rows it needs (D1 bills rows read).
   */
  async lookup(
    graphId: string,
    uuids: string[],
    range: { lo: string | null; hi: string | null } | null,
  ): Promise<{ rows: StoredBlock[]; inRange: StoredBlock[] }> {
    const statements = [
      this.db
        .prepare(
          `SELECT ${BLOCK_COLUMNS} FROM semantic_blocks
           WHERE graph_id = ? AND block_uuid IN (SELECT value FROM json_each(?))`,
        )
        .bind(graphId, JSON.stringify(uuids)),
    ];
    if (range) {
      const upper = range.hi === null ? "" : " AND block_uuid <= ?";
      const args = range.hi === null ? [graphId, range.lo ?? ""] : [graphId, range.lo ?? "", range.hi];
      statements.push(
        this.db
          .prepare(`SELECT ${BLOCK_COLUMNS} FROM semantic_blocks WHERE graph_id = ? AND block_uuid > ?${upper}`)
          .bind(...args),
      );
    }
    const [rows, inRange] = await this.db.batch(statements);
    return {
      rows: (rows.results as BlockRow[]).map(toBlock),
      inRange: inRange ? (inRange.results as BlockRow[]).map(toBlock) : [],
    };
  }

  /**
   * A page's block rows, in block uuid order, through the (graph_id, page_uuid) index
   * semantic_blocks_graph_page (migration 0009). Sorted here: an ORDER BY block_uuid lets SQLite walk
   * the (graph_id, block_uuid) index instead and read every row of the graph (measured: 3,050 rows read
   * for a 50-row page).
   */
  async pageRows(graphId: string, pageUuid: string): Promise<PageRow[]> {
    const { results } = await this.db
      .prepare(`SELECT ${BLOCK_COLUMNS}, section_vector_id FROM semantic_blocks WHERE graph_id = ? AND page_uuid = ?`)
      .bind(graphId, pageUuid)
      .all<BlockRow & { section_vector_id: string | null }>();
    return results
      .map((r) => ({ ...toBlock(r), sectionVectorId: r.section_vector_id }))
      .sort((a, b) => (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0));
  }

  /** A page's stored sections by ordinal, through the (graph_id, page_uuid) index semantic_sections_graph_page. */
  async pageSections(graphId: string, pageUuid: string): Promise<StoredSection[]> {
    const { results } = await this.db
      .prepare(
        "SELECT vector_id, ordinal, hash, members, words FROM semantic_sections WHERE graph_id = ? AND page_uuid = ?",
      )
      .bind(graphId, pageUuid)
      .all<{ vector_id: string; ordinal: number; hash: string; members: number; words: number }>();
    return results
      .map((r) => ({ vectorId: r.vector_id, ordinal: r.ordinal, hash: r.hash, members: r.members, words: r.words }))
      .sort((a, b) => a.ordinal - b.ordinal);
  }

  /** Up to `limit` unrefused dirty pages of the graph, in page uuid order (the primary key). */
  async dirtyPages(graphId: string, limit: number): Promise<string[]> {
    const { results } = await this.db
      .prepare("SELECT page_uuid FROM semantic_dirty WHERE graph_id = ? AND refused IS NULL ORDER BY page_uuid LIMIT ?")
      .bind(graphId, limit)
      .all<{ page_uuid: string }>();
    return results.map((r) => r.page_uuid);
  }

  /** The subset of these vector ids that are retired block vectors of the graph (primary-key lookups). */
  async retiredIn(graphId: string, vectorIds: string[]): Promise<string[]> {
    const { results } = await this.db
      .prepare(
        `SELECT vector_id FROM semantic_retired_vectors
         WHERE vector_id IN (SELECT value FROM json_each(?)) AND +graph_id = ?`,
      )
      .bind(JSON.stringify(vectorIds), graphId)
      .all<{ vector_id: string }>();
    return results.map((r) => r.vector_id);
  }

  /** Vectors stored across all graphs (sections plus retired), from the state rows (migration 0009). */
  async vectorTotal(): Promise<number> {
    const row = await this.db.prepare("SELECT coalesce(sum(vectors), 0) AS n FROM semantic_state").first<{ n: number }>();
    if (row === null) throw new Error("sum(vectors) returned no row");
    return row.n;
  }

  /** Chunks embedded on `day` (UTC, YYYY-MM-DD) across all graphs, from the state rows. */
  async embedsToday(day: string): Promise<number> {
    const row = await this.db
      .prepare("SELECT coalesce(sum(embeds_today), 0) AS n FROM semantic_state WHERE embeds_day = ?")
      .bind(day)
      .first<{ n: number }>();
    if (row === null) throw new Error("sum(embeds_today) returned no row");
    return row.n;
  }

  /**
   * True when no page of the graph waits for its sections: no dirty row with `refused` null. One
   * EXISTS through the semantic_dirty primary key, which stops at the first pending row.
   */
  async pendingReady(graphId: string): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT EXISTS (SELECT 1 FROM semantic_dirty WHERE graph_id = ? AND refused IS NULL) AS pending")
      .bind(graphId)
      .first<{ pending: number }>();
    if (row === null) throw new Error("pending query returned no row");
    return row.pending === 0;
  }

  /**
   * One page's sections, atomically: section upserts, dropped ordinals, members' section ids, the
   * page's retired rows and dirty row, and the graph's embeddings for the day.
   */
  async commitSections(c: SectionCommit): Promise<void> {
    const statements = c.upserts.map((x) =>
      this.db
        .prepare(
          `INSERT INTO semantic_sections (vector_id, graph_id, page_uuid, ordinal, hash, members, words)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(vector_id) DO UPDATE SET hash = excluded.hash, members = excluded.members, words = excluded.words`,
        )
        .bind(x.vectorId, c.graphId, c.pageUuid, x.ordinal, x.hash, x.members, x.words),
    );
    statements.push(...this.vectorDeletes(c.graphId, c.deleteSectionIds, c.deleteRetiredIds));
    for (const m of c.members) {
      // The (graph_id, block_uuid) unique index.
      statements.push(
        this.db
          .prepare(
            `UPDATE semantic_blocks SET section_vector_id = ?
             WHERE graph_id = ? AND block_uuid IN (SELECT value FROM json_each(?))`,
          )
          .bind(m.sectionVectorId, c.graphId, JSON.stringify(m.uuids)),
      );
    }
    statements.push(
      this.db.prepare("DELETE FROM semantic_dirty WHERE graph_id = ? AND page_uuid = ?").bind(c.graphId, c.pageUuid),
      this.db
        .prepare(
          `UPDATE semantic_state SET embeds_today = CASE WHEN embeds_day = ? THEN embeds_today + ? ELSE ? END,
             embeds_day = ? WHERE graph_id = ?`,
        )
        .bind(c.day, c.embedded, c.embedded, c.day, c.graphId),
    );
    await this.db.batch(statements);
  }

  /**
   * Refuses a page with `reason` (it stays dirty but no longer holds the graph in 'building') and
   * deletes the section and retired rows in `deleteIds`, whose vectors are already deleted.
   */
  async refusePage(graphId: string, pageUuid: string, reason: string, deleteIds: string[]): Promise<void> {
    await this.db.batch([
      ...this.vectorDeletes(graphId, deleteIds, deleteIds),
      this.db
        .prepare(
          `INSERT INTO semantic_dirty (graph_id, page_uuid, refused) VALUES (?, ?, ?)
           ON CONFLICT(graph_id, page_uuid) DO UPDATE SET refused = excluded.refused`,
        )
        .bind(graphId, pageUuid, reason),
    ]);
  }

  /** The graph's stored vectors, pending pages (up to `PENDING_PAGES_SHOWN + 1`) and refused pages. */
  async sectionCounts(graphId: string): Promise<SectionCounts> {
    const row = await this.db
      .prepare(
        `SELECT coalesce((SELECT vectors FROM semantic_state WHERE graph_id = ?), 0) AS vectors,
           (SELECT count(*) FROM (SELECT 1 FROM semantic_dirty WHERE graph_id = ? AND refused IS NULL LIMIT ?)) AS pending,
           (SELECT count(*) FROM semantic_dirty WHERE graph_id = ? AND refused IS NOT NULL) AS refused`,
      )
      .bind(graphId, graphId, PENDING_PAGES_SHOWN + 1, graphId)
      .first<SectionCounts>();
    if (!row) throw new Error("section count query returned no row");
    return row;
  }

  /** Deletes of a graph's section and retired rows by vector id (primary keys); none for empty lists. */
  private vectorDeletes(graphId: string, sectionIds: string[], retiredIds: string[]): D1PreparedStatement[] {
    const out: D1PreparedStatement[] = [];
    if (sectionIds.length > 0) {
      out.push(
        this.db
          .prepare("DELETE FROM semantic_sections WHERE vector_id IN (SELECT value FROM json_each(?)) AND +graph_id = ?")
          .bind(JSON.stringify(sectionIds), graphId),
      );
    }
    if (retiredIds.length > 0) {
      out.push(
        this.db
          .prepare("DELETE FROM semantic_retired_vectors WHERE vector_id IN (SELECT value FROM json_each(?)) AND +graph_id = ?")
          .bind(JSON.stringify(retiredIds), graphId),
      );
    }
    return out;
  }

  /** Vectors stored across all graphs, from the state rows' block counts (migration 0003). */
  async total(): Promise<number> {
    const row = await this.db.prepare("SELECT coalesce(sum(blocks), 0) AS n FROM semantic_state").first<{ n: number }>();
    if (row === null) throw new Error("sum(blocks) returned no row");
    return row.n;
  }

  /** The page's block writes and deletes and the graph's new state, atomically. */
  async commit({ upserts, deleteVectorIds, dirty = [], deleteSectionIds = [], deleteRetiredIds = [], state }: PageCommit): Promise<void> {
    const statements = this.vectorDeletes(state.graphId, deleteSectionIds, deleteRetiredIds);
    statements.push(...upserts.map((d) =>
      this.db
        .prepare(
          `INSERT INTO semantic_blocks (${BLOCK_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(vector_id) DO UPDATE SET page_uuid = excluded.page_uuid, page_title = excluded.page_title,
             breadcrumb = excluded.breadcrumb, text = excluded.text, tags = excluded.tags, hash = excluded.hash`,
        )
        .bind(
          d.vectorId,
          state.graphId,
          d.uuid,
          d.pageId,
          d.pageTitle,
          JSON.stringify(d.breadcrumb),
          d.text,
          JSON.stringify(d.tags),
          d.hash,
        ),
    ));
    if (deleteVectorIds.length > 0) {
      statements.push(
        this.db
          .prepare("DELETE FROM semantic_blocks WHERE vector_id IN (SELECT value FROM json_each(?))")
          .bind(JSON.stringify(deleteVectorIds)),
      );
    }
    if (dirty.length > 0) {
      // The semantic_dirty primary key; WHERE true lets SQLite parse the upsert after a SELECT.
      statements.push(
        this.db
          .prepare(
            `INSERT INTO semantic_dirty (graph_id, page_uuid) SELECT ?, value FROM json_each(?) WHERE true
             ON CONFLICT(graph_id, page_uuid) DO UPDATE SET refused = NULL`,
          )
          .bind(state.graphId, JSON.stringify(dirty)),
      );
    }
    statements.push(this.saveStatement(state));
    await this.db.batch(statements);
  }

  async save(state: IndexState): Promise<void> {
    await this.saveStatement(state).run();
  }

  private saveStatement(s: IndexState): D1PreparedStatement {
    return this.db
      .prepare(
        `UPDATE semantic_state SET epoch = ?, t = ?, pending_t = ?, cursor = ?, last_uuid = ?, status = ?, error = ?,
           indexed_at = ? WHERE graph_id = ?`,
      )
      .bind(s.epoch, s.t, s.pendingT, s.cursor, s.lastUuid, s.status, s.error, s.indexedAt, s.graphId);
  }

  /**
   * Up to `limit` vector IDs of graphs that are no longer connected, after dropping the state of
   * disconnected graphs that have no rows left.
   */
  async orphans(limit: number): Promise<string[]> {
    const [, orphans] = await this.db.batch([
      this.db.prepare(
        `DELETE FROM semantic_state WHERE graph_id NOT IN (SELECT graph_id FROM graphs)
         AND NOT EXISTS (SELECT 1 FROM semantic_blocks b WHERE b.graph_id = semantic_state.graph_id)`,
      ),
      // Every graph with stored rows has a state row (lease creates it before any write, and it is
      // dropped above only once no rows are left), so pick the disconnected graphs from the few state
      // rows and reach their blocks through the (graph_id, block_uuid) index. Filtering the blocks
      // directly, or as a JOIN, scans every block on every run (measured on D1: 2 rows read vs 10,100).
      this.db
        .prepare(
          `SELECT vector_id FROM semantic_blocks WHERE graph_id IN
             (SELECT graph_id FROM semantic_state WHERE graph_id NOT IN (SELECT graph_id FROM graphs))
           LIMIT ?`,
        )
        .bind(limit),
    ]);
    return (orphans.results as { vector_id: string }[]).map((r) => r.vector_id);
  }

  async deleteVectors(vectorIds: string[]): Promise<void> {
    await this.db
      .prepare("DELETE FROM semantic_blocks WHERE vector_id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(vectorIds))
      .run();
  }

  /** Stored blocks of one graph by vector ID, and by block UUID, in one round trip. */
  async blocksFor(graphId: string, vectorIds: string[], uuids: string[]): Promise<StoredBlock[]> {
    const { results } = await this.db
      .prepare(
        `SELECT ${BLOCK_COLUMNS} FROM semantic_blocks WHERE graph_id = ?
         AND (vector_id IN (SELECT value FROM json_each(?)) OR block_uuid IN (SELECT value FROM json_each(?)))`,
      )
      .bind(graphId, JSON.stringify(vectorIds), JSON.stringify(uuids))
      .all<BlockRow>();
    return results.map(toBlock);
  }

  /** Indexed blocks of one graph (0 before its first run), and of all graphs, from the state rows. */
  async counts(graphId: string): Promise<{ graph: number; total: number }> {
    const row = await this.db
      .prepare(
        `SELECT coalesce((SELECT blocks FROM semantic_state WHERE graph_id = ?), 0) AS graph,
           (SELECT coalesce(sum(blocks), 0) FROM semantic_state) AS total`,
      )
      .bind(graphId)
      .first<{ graph: number; total: number }>();
    if (!row) throw new Error("count query returned no row");
    return row;
  }
}
