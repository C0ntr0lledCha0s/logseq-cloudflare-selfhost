import { PENDING_PAGES_SHOWN, SECTION_PAGE_ROWS } from "./config";
import type { BlockDocument } from "./document";

/**
 * The error of a graph that was disconnected: its rows and vectors are being deleted (`orphans`), and
 * the indexer leaves it alone until they are, even once it is connected again.
 */
export const ORPHANED_ERROR = "the graph was disconnected; its old index is being deleted before it is indexed again";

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
  /** The row key (no vector is written under it since migration 0010, unless it is still retired). */
  vectorId: string;
  graphId: string;
  uuid: string;
  pageId: string;
  pageTitle: string;
  breadcrumb: string[];
  text: string;
  tags: string[];
  hash: string;
  /** The section the block is a member of; null until its page's sections are built. */
  sectionVectorId: string | null;
  /**
   * `vectorId` is still a block vector in Vectorize (semantic_retired_vectors), only during the rebuild
   * after migration 0010. Read by `blocksFor` and `pageRows`; false from `lookup`.
   */
  retired: boolean;
  /**
   * The words and member blocks of the block's section (semantic_sections), from `blocksFor` only, for
   * search's short weighting and `section-blocks`; null from the other reads and for a block in no section.
   */
  sectionWords: number | null;
  sectionMembers: number | null;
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
  section_vector_id: string | null;
  retired?: number;
  section_words?: number | null;
  section_members?: number | null;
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
    sectionVectorId: row.section_vector_id,
    retired: row.retired === 1,
    sectionWords: row.section_words ?? null,
    sectionMembers: row.section_members ?? null,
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
/** What a read returns: the written columns and the block's section. */
const READ_COLUMNS = `${BLOCK_COLUMNS}, section_vector_id`;
/** 1 when the row's own vector id is a retired block vector: one primary-key probe of semantic_retired_vectors. */
const RETIRED_EXISTS = "EXISTS (SELECT 1 FROM semantic_retired_vectors r WHERE r.vector_id = semantic_blocks.vector_id)";
const RETIRED = `${RETIRED_EXISTS} AS retired`;

/** What one feed page changes, written in one D1 batch with the graph's new state. */
export interface PageCommit {
  upserts: BlockDocument[];
  deleteVectorIds: string[];
  /**
   * Pages to mark dirty (their sections are rebuilt). Marking a refused page clears its reason only
   * for a page in `shrunk` (a row left it); an edit or an added row can't bring it under the limit,
   * so it stays refused and its rows are not read again.
   */
  dirty?: string[];
  shrunk?: string[];
  /**
   * Block uuids whose page changed: their section id, a section of the page they left, is cleared, so
   * deleting the block later can't delete that page's section. A separate statement, not a column of
   * the upsert, so an edit in place writes no section index entry.
   */
  moved?: string[];
  /** Section and retired vector rows of this graph to delete (their vectors already deleted from Vectorize). */
  deleteSectionIds?: string[];
  deleteRetiredIds?: string[];
  state: IndexState;
}

/** A block row of a page, with the section it is in (null until the page's sections are built). */
export type PageRow = StoredBlock;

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
  /** The block rows this commit writes (section ids set, retired rows deleted), added to blocks_today. */
  blocks?: number;
}

/** A graph's section figures for semantic_index_status. */
export interface SectionCounts {
  /** Vectors stored for the graph: sections plus retired block vectors. */
  vectors: number;
  /** Unrefused dirty pages, counted up to `PENDING_PAGES_SHOWN + 1`. */
  pending: number;
  refused: number;
  /** One refused page and its stored reason (through semantic_dirty_refused); null when none is refused. */
  refusedPage: { pageUuid: string; reason: string } | null;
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
          `SELECT ${READ_COLUMNS} FROM semantic_blocks
           WHERE graph_id = ? AND block_uuid IN (SELECT value FROM json_each(?))`,
        )
        .bind(graphId, JSON.stringify(uuids)),
    ];
    if (range) {
      const upper = range.hi === null ? "" : " AND block_uuid <= ?";
      const args = range.hi === null ? [graphId, range.lo ?? ""] : [graphId, range.lo ?? "", range.hi];
      statements.push(
        this.db
          .prepare(`SELECT ${READ_COLUMNS} FROM semantic_blocks WHERE graph_id = ? AND block_uuid > ?${upper}`)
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
   * A page's block rows (at most SECTION_PAGE_ROWS + 1), in block uuid order, through the (graph_id, page_uuid) index
   * semantic_blocks_graph_page (migration 0010), each with whether its own vector is still retired (a
   * primary-key probe per row). Sorted here: an ORDER BY block_uuid lets SQLite walk the
   * (graph_id, block_uuid) index instead and read every row of the graph (measured: 3,050 rows read
   * for a 50-row page).
   */
  async pageRows(graphId: string, pageUuid: string): Promise<PageRow[]> {
    return toPageRows((await this.pageRowsStatement(graphId, pageUuid).all<BlockRow>()).results);
  }

  /**
   * At most SECTION_PAGE_ROWS + 1 rows: one more than the limit is enough to refuse the page, so a
   * refused page costs at most that many rows read each time it is re-read (spec 3.4).
   */
  private pageRowsStatement(graphId: string, pageUuid: string): D1PreparedStatement {
    return this.db
      .prepare(`SELECT ${READ_COLUMNS}, ${RETIRED} FROM semantic_blocks WHERE graph_id = ? AND page_uuid = ? LIMIT ?`)
      .bind(graphId, pageUuid, SECTION_PAGE_ROWS + 1);
  }

  /**
   * Every retired block vector of a page, for a refused page whose rows were read only up to
   * SECTION_PAGE_ROWS + 1: the page's rows through semantic_blocks_graph_page, each with a primary-key
   * probe of semantic_retired_vectors. Read once per refusal (a refused page is not read again until a
   * row leaves it), and only while the graph has a retired row at all (one row of semantic_retired_graph),
   * so a refusal after the rebuild still reads at most SECTION_PAGE_ROWS + 1 rows.
   */
  async pageRetired(graphId: string, pageUuid: string): Promise<string[]> {
    const any = await this.db
      .prepare("SELECT EXISTS (SELECT 1 FROM semantic_retired_vectors WHERE graph_id = ?) AS any")
      .bind(graphId)
      .first<{ any: number }>();
    if (!any?.any) return [];
    const { results } = await this.db
      .prepare(`SELECT vector_id FROM semantic_blocks WHERE graph_id = ? AND page_uuid = ? AND ${RETIRED_EXISTS}`)
      .bind(graphId, pageUuid)
      .all<{ vector_id: string }>();
    return results.map((r) => r.vector_id);
  }

  /** A page's stored sections by ordinal, through the (graph_id, page_uuid) index semantic_sections_graph_page. */
  async pageSections(graphId: string, pageUuid: string): Promise<StoredSection[]> {
    return toSections((await this.pageSectionsStatement(graphId, pageUuid).all<SectionDbRow>()).results);
  }

  private pageSectionsStatement(graphId: string, pageUuid: string): D1PreparedStatement {
    return this.db
      .prepare("SELECT vector_id, ordinal, hash, members, words FROM semantic_sections WHERE graph_id = ? AND page_uuid = ?")
      .bind(graphId, pageUuid);
  }

  /**
   * What one section step reads, in one D1 round trip: each page's rows and sections (`pageRows`,
   * `pageSections`), the vectors stored across graphs (`vectorTotal`) and the chunks embedded and block
   * rows written by section steps on `day` (`embedsToday`, `blocksToday`).
   */
  async sectionInputs(
    graphId: string,
    pageUuids: string[],
    day: string,
  ): Promise<{ pages: { pageUuid: string; rows: PageRow[]; sections: StoredSection[] }[]; vectorTotal: number; embedsToday: number; blocksToday: number }> {
    const results = await this.db.batch([
      ...pageUuids.flatMap((p) => [this.pageRowsStatement(graphId, p), this.pageSectionsStatement(graphId, p)]),
      this.vectorTotalStatement(),
      this.embedsTodayStatement(day),
    ]);
    const n = pageUuids.length * 2;
    return {
      pages: pageUuids.map((pageUuid, i) => ({
        pageUuid,
        rows: toPageRows(results[2 * i].results as BlockRow[]),
        sections: toSections(results[2 * i + 1].results as SectionDbRow[]),
      })),
      vectorTotal: sumOf(results[n].results[0] as { n: number } | undefined, "sum(vectors)"),
      embedsToday: sumOf(results[n + 1].results[0] as { n: number } | undefined, "sum(embeds_today)"),
      blocksToday: sumOf(results[n + 1].results[0] as { blocks: number } | undefined, "sum(blocks_today)", "blocks"),
    };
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

  /** Vectors stored across all graphs (sections plus retired), from the state rows (migration 0010). */
  async vectorTotal(): Promise<number> {
    return sumOf((await this.vectorTotalStatement().first<{ n: number }>()) ?? undefined, "sum(vectors)");
  }

  private vectorTotalStatement(): D1PreparedStatement {
    return this.db.prepare("SELECT coalesce(sum(vectors), 0) AS n FROM semantic_state");
  }

  /** Chunks embedded on `day` (UTC, YYYY-MM-DD) across all graphs, from the state rows. */
  async embedsToday(day: string): Promise<number> {
    return sumOf((await this.embedsTodayStatement(day).first<{ n: number }>()) ?? undefined, "sum(embeds_today)");
  }

  private embedsTodayStatement(day: string): D1PreparedStatement {
    return this.db
      .prepare("SELECT coalesce(sum(embeds_today), 0) AS n, coalesce(sum(blocks_today), 0) AS blocks FROM semantic_state WHERE embeds_day = ?")
      .bind(day);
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
    await this.db.batch(this.sectionStatements(c));
  }

  private sectionStatements(c: SectionCommit): D1PreparedStatement[] {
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
      // The (graph_id, block_uuid) unique index; a member already in this section is not rewritten.
      statements.push(
        this.db
          .prepare(
            `UPDATE semantic_blocks SET section_vector_id = ?1
             WHERE graph_id = ?2 AND block_uuid IN (SELECT value FROM json_each(?3)) AND section_vector_id IS NOT ?1`,
          )
          .bind(m.sectionVectorId, c.graphId, JSON.stringify(m.uuids)),
      );
    }
    statements.push(
      this.db.prepare("DELETE FROM semantic_dirty WHERE graph_id = ? AND page_uuid = ?").bind(c.graphId, c.pageUuid),
      this.db
        .prepare(
          `UPDATE semantic_state SET embeds_today = CASE WHEN embeds_day = ?1 THEN embeds_today + ?2 ELSE ?2 END,
             blocks_today = CASE WHEN embeds_day = ?1 THEN blocks_today + ?3 ELSE ?3 END,
             embeds_day = ?1 WHERE graph_id = ?4`,
        )
        .bind(c.day, c.embedded, c.blocks ?? 0, c.graphId),
    );
    return statements;
  }

  /**
   * Refuses a page with `reason` (it stays dirty but no longer holds the graph in 'building') and
   * deletes the section and retired rows in `deleteIds`, whose vectors are already deleted.
   */
  async refusePage(graphId: string, pageUuid: string, reason: string, deleteIds: string[]): Promise<void> {
    await this.db.batch(this.refuseStatements({ graphId, pageUuid, reason, deleteIds }));
  }

  private refuseStatements({ graphId, pageUuid, reason, deleteIds }: PageRefusal): D1PreparedStatement[] {
    return [
      ...this.vectorDeletes(graphId, deleteIds, deleteIds),
      this.db
        .prepare(
          `INSERT INTO semantic_dirty (graph_id, page_uuid, refused) VALUES (?, ?, ?)
           ON CONFLICT(graph_id, page_uuid) DO UPDATE SET refused = excluded.refused`,
        )
        .bind(graphId, pageUuid, reason),
    ];
  }

  /**
   * One section step's writes in one D1 batch, after its Vectorize writes: each built page's
   * `commitSections` and each refused page's `refusePage`.
   */
  async commitSectionStep(commits: SectionCommit[], refusals: PageRefusal[]): Promise<void> {
    const statements = [...commits.flatMap((c) => this.sectionStatements(c)), ...refusals.flatMap((r) => this.refuseStatements(r))];
    if (statements.length > 0) await this.db.batch(statements);
  }

  /**
   * The graph's stored vectors (its state row), pending pages (up to `PENDING_PAGES_SHOWN + 1`, through
   * the semantic_dirty primary key) and refused pages (the partial index semantic_dirty_refused, so the
   * count reads only refused rows, not the graph's pending ones), with one refused page's uuid and reason.
   */
  async sectionCounts(graphId: string): Promise<SectionCounts> {
    const refused = "FROM semantic_dirty WHERE graph_id = ?4 AND refused IS NOT NULL";
    const row = await this.db
      .prepare(
        `SELECT coalesce((SELECT vectors FROM semantic_state WHERE graph_id = ?1), 0) AS vectors,
           (SELECT count(*) FROM (SELECT 1 FROM semantic_dirty WHERE graph_id = ?2 AND refused IS NULL LIMIT ?3)) AS pending,
           (SELECT count(*) ${refused}) AS refused,
           (SELECT json_array(page_uuid, refused) ${refused} LIMIT 1) AS refused_page`,
      )
      .bind(graphId, graphId, PENDING_PAGES_SHOWN + 1, graphId)
      .first<{ vectors: number; pending: number; refused: number; refused_page: string | null }>();
    if (!row) throw new Error("section count query returned no row");
    const page = row.refused_page === null ? null : (JSON.parse(row.refused_page) as [string, string]);
    return {
      vectors: row.vectors,
      pending: row.pending,
      refused: row.refused,
      refusedPage: page === null ? null : { pageUuid: page[0], reason: page[1] },
    };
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

  /** The page's block writes and deletes and the graph's new state, atomically. */
  async commit({ upserts, deleteVectorIds, dirty = [], shrunk = [], moved = [], deleteSectionIds = [], deleteRetiredIds = [], state }: PageCommit): Promise<void> {
    const statements = this.vectorDeletes(state.graphId, deleteSectionIds, deleteRetiredIds);
    if (moved.length > 0) {
      // The (graph_id, block_uuid) unique index.
      statements.push(
        this.db
          .prepare(
            `UPDATE semantic_blocks SET section_vector_id = NULL
             WHERE graph_id = ? AND block_uuid IN (SELECT value FROM json_each(?)) AND section_vector_id IS NOT NULL`,
          )
          .bind(state.graphId, JSON.stringify(moved)),
      );
    }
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
            `INSERT INTO semantic_dirty (graph_id, page_uuid) SELECT ?1, value FROM json_each(?2) WHERE true
             ON CONFLICT(graph_id, page_uuid) DO UPDATE SET refused = NULL
             WHERE excluded.page_uuid IN (SELECT value FROM json_each(?3))`,
          )
          .bind(state.graphId, JSON.stringify(dirty), JSON.stringify(shrunk)),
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
   * Up to `limit` vector IDs (sections, then retired block vectors) of graphs being cleared, in one
   * batch that first settles the state rows: a disconnected graph with no rows left in any of the four
   * tables loses its state; a disconnected graph is marked with ORPHANED_ERROR and reset to a full
   * listing (restart values); a marked graph that was connected again and has no rows left loses the
   * mark, so its next run lists it in full. The same batch deletes the marked graphs' block and dirty
   * rows, which hold no vector. A marked graph is cleared to the last row even once it is connected
   * again (the indexer skips it meanwhile), so a reconnect never resumes from the old position with
   * its block rows gone or leaves a section or retired vector behind.
   */
  async orphans(limit: number): Promise<string[]> {
    // Every graph with stored rows has a state row (lease creates it before any write, and it is
    // dropped below only once no rows are left), so pick the graphs from the few state rows and reach
    // their rows through the (graph_id)-led indexes: semantic_sections_graph_page,
    // semantic_retired_graph, semantic_blocks_graph_page and the semantic_dirty primary key. Filtering
    // the rows directly, or as a JOIN, scans every row on every run (measured on D1: 2 rows read vs 10,100).
    const empty = `NOT EXISTS (SELECT 1 FROM semantic_blocks b WHERE b.graph_id = semantic_state.graph_id)
         AND NOT EXISTS (SELECT 1 FROM semantic_sections x WHERE x.graph_id = semantic_state.graph_id)
         AND NOT EXISTS (SELECT 1 FROM semantic_retired_vectors r WHERE r.graph_id = semantic_state.graph_id)
         AND NOT EXISTS (SELECT 1 FROM semantic_dirty d WHERE d.graph_id = semantic_state.graph_id)`;
    const marked = "(SELECT graph_id FROM semantic_state WHERE error = ?)";
    const [, , , sections, retired] = await this.db.batch([
      this.db.prepare(`DELETE FROM semantic_state WHERE graph_id NOT IN (SELECT graph_id FROM graphs) AND ${empty}`),
      this.db
        .prepare(`UPDATE semantic_state SET error = NULL WHERE error = ? AND graph_id IN (SELECT graph_id FROM graphs) AND ${empty}`)
        .bind(ORPHANED_ERROR),
      this.db
        .prepare(
          `UPDATE semantic_state SET epoch = NULL, t = NULL, pending_t = NULL, cursor = NULL, last_uuid = NULL,
             status = 'building', error = ?1
           WHERE graph_id NOT IN (SELECT graph_id FROM graphs) AND error IS NOT ?1`,
        )
        .bind(ORPHANED_ERROR),
      this.db.prepare(`SELECT vector_id FROM semantic_sections WHERE graph_id IN ${marked} LIMIT ?`).bind(ORPHANED_ERROR, limit),
      this.db.prepare(`SELECT vector_id FROM semantic_retired_vectors WHERE graph_id IN ${marked} LIMIT ?`).bind(ORPHANED_ERROR, limit),
      this.db.prepare(`DELETE FROM semantic_blocks WHERE graph_id IN ${marked}`).bind(ORPHANED_ERROR),
      this.db.prepare(`DELETE FROM semantic_dirty WHERE graph_id IN ${marked}`).bind(ORPHANED_ERROR),
    ]);
    const ids = [...(sections.results as { vector_id: string }[]), ...(retired.results as { vector_id: string }[])];
    return ids.slice(0, limit).map((r) => r.vector_id);
  }

  /** Deletes section and retired rows by vector ID (primary keys), once their vectors are deleted. */
  async deleteVectors(vectorIds: string[]): Promise<void> {
    const ids = JSON.stringify(vectorIds);
    await this.db.batch([
      this.db.prepare("DELETE FROM semantic_sections WHERE vector_id IN (SELECT value FROM json_each(?))").bind(ids),
      this.db.prepare("DELETE FROM semantic_retired_vectors WHERE vector_id IN (SELECT value FROM json_each(?))").bind(ids),
    ]);
  }

  /**
   * Stored blocks of one graph, in one statement (spec 3.5): the members of the sections in
   * `vectorIds` (the (graph_id, section_vector_id) index), the rows whose own vector id in `vectorIds`
   * is still a retired block vector and that are in no section yet (primary key, then a primary-key
   * probe of semantic_retired_vectors), and the rows of the keyword hits in `uuids` (the
   * (graph_id, block_uuid) index). A row can't answer both as a retired id and through a section: a
   * block in a section is never resolved by its retired id. Each row carries its section's words and
   * members (a primary-key probe of semantic_sections per row, as a correlated subquery rather than a
   * join, so the columns of the two tables never clash).
   *
   * The three kinds are a UNION of row keys, each branch on its own index, and the rows are then read
   * by primary key. Written as one WHERE with the three conditions ORed, SQLite scanned every block
   * row of the graph on each search; a test meters the rows read.
   */
  async blocksFor(graphId: string, vectorIds: string[], uuids: string[]): Promise<StoredBlock[]> {
    const { results } = await this.db
      .prepare(
        `SELECT ${READ_COLUMNS}, (section_vector_id IS NULL AND ${RETIRED_EXISTS}) AS retired,
           (SELECT x.words FROM semantic_sections x WHERE x.vector_id = semantic_blocks.section_vector_id) AS section_words,
           (SELECT x.members FROM semantic_sections x WHERE x.vector_id = semantic_blocks.section_vector_id) AS section_members
         FROM semantic_blocks WHERE vector_id IN (
           SELECT b.vector_id FROM semantic_blocks b
             WHERE b.graph_id = ?1 AND b.section_vector_id IN (SELECT value FROM json_each(?2))
           UNION
           SELECT b.vector_id FROM semantic_blocks b
             WHERE b.vector_id IN (SELECT value FROM json_each(?2)) AND +b.graph_id = ?1 AND b.section_vector_id IS NULL
               AND EXISTS (SELECT 1 FROM semantic_retired_vectors r WHERE r.vector_id = b.vector_id)
           UNION
           SELECT b.vector_id FROM semantic_blocks b
             WHERE b.graph_id = ?1 AND b.block_uuid IN (SELECT value FROM json_each(?3)))`,
      )
      .bind(graphId, JSON.stringify(vectorIds), JSON.stringify(uuids))
      .all<BlockRow>();
    return results.map(toBlock);
  }

  /**
   * The page of each of these section vector ids that is a section of the graph, by the
   * semantic_sections primary key (one probe per id). An id with no row (a retired block id, or a
   * section deleted since Vectorize answered) is absent.
   */
  async sectionsFor(graphId: string, vectorIds: string[]): Promise<Map<string, string>> {
    const { results } = await this.db
      .prepare(
        `SELECT vector_id, page_uuid FROM semantic_sections
         WHERE vector_id IN (SELECT value FROM json_each(?)) AND +graph_id = ?`,
      )
      .bind(JSON.stringify(vectorIds), graphId)
      .all<{ vector_id: string; page_uuid: string }>();
    return new Map(results.map((r) => [r.vector_id, r.page_uuid]));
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

interface SectionDbRow {
  vector_id: string;
  ordinal: number;
  hash: string;
  members: number;
  words: number;
}

/** A page refused by the section step: its reason and the section and retired ids already deleted from Vectorize. */
export interface PageRefusal {
  graphId: string;
  pageUuid: string;
  reason: string;
  deleteIds: string[];
}

function toPageRows(rows: BlockRow[]): PageRow[] {
  return rows.map(toBlock).sort((a, b) => (a.uuid < b.uuid ? -1 : a.uuid > b.uuid ? 1 : 0));
}

function toSections(rows: SectionDbRow[]): StoredSection[] {
  return rows
    .map((r) => ({ vectorId: r.vector_id, ordinal: r.ordinal, hash: r.hash, members: r.members, words: r.words }))
    .sort((a, b) => a.ordinal - b.ordinal);
}

function sumOf(row: object | undefined, what: string, column = "n"): number {
  const value = (row as Record<string, unknown> | undefined)?.[column];
  if (typeof value !== "number") throw new Error(`${what} returned no row`);
  return value;
}
