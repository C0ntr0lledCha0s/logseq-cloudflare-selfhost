import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { PENDING_PAGES_SHOWN } from "../src/semantic/config";
import { type IndexState, type SectionCommit, SemanticStore, initialState } from "../src/semantic/store";

// Migration 0010 and the SemanticStore primitives for section embeddings (spec 2026-12-03 section 3.2,
// plan stage 2). Real D1 with every migration applied. Example data only.

const G1 = "11111111-1111-1111-1111-111111111111";
const G2 = "33333333-3333-3333-3333-333333333333";
const G3 = "55555555-5555-5555-5555-555555555555";
const PAGE_A = "aaaaaaaa-0000-0000-0000-000000000000";
const PAGE_B = "bbbbbbbb-0000-0000-0000-000000000000";
const DAY = "2026-12-18";

/** Migration files as the tests apply them (vitest.config.ts injects TEST_MIGRATIONS). */
function migration(prefix: string): string[] {
  const all = (env as unknown as { TEST_MIGRATIONS: { name: string; queries: string[] }[] }).TEST_MIGRATIONS;
  const found = all.find((m) => m.name.startsWith(prefix));
  if (!found) throw new Error(`no migration ${prefix}`);
  return found.queries;
}

async function run(queries: string[]): Promise<void> {
  for (const query of queries) await env.DB.prepare(query).run();
}

const store = (db: D1Database = env.DB) => new SemanticStore(db);

/** A state row as the indexer's lease creates it. */
async function lease(graphId: string): Promise<IndexState> {
  const state = await store().lease(graphId, 0, 0);
  if (!state) throw new Error("lease refused");
  return state;
}

/** `n` block rows of one graph on one page, block uuids `${prefix}-b00001` and up. */
async function seedBlocks(graphId: string, pageUuid: string, n: number, prefix: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO semantic_blocks (vector_id, graph_id, block_uuid, page_uuid, page_title, breadcrumb, text, tags, hash)
     WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?)
     SELECT ? || '-v' || printf('%05d', i), ?, ? || '-b' || printf('%05d', i), ?, 'zz page', '[]', 'zz text ' || i, '[]', 'h' || i
     FROM k`,
  )
    .bind(n, prefix, graphId, prefix, pageUuid)
    .run();
}

/** A retired block vector, as migration 0010's copy records one. */
async function retire(graphId: string, vectorId: string): Promise<void> {
  await env.DB.prepare("INSERT INTO semantic_retired_vectors (vector_id, graph_id) VALUES (?, ?)").bind(vectorId, graphId).run();
}

/** Each state row's `vectors` equals its graph's section and retired rows (the triggers keep it exact). */
async function expectExactVectors(): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT graph_id, vectors,
       (SELECT count(*) FROM semantic_sections x WHERE x.graph_id = s.graph_id)
       + (SELECT count(*) FROM semantic_retired_vectors r WHERE r.graph_id = s.graph_id) AS actual
     FROM semantic_state s`,
  ).all<{ graph_id: string; vectors: number; actual: number }>();
  expect(results.length).toBeGreaterThan(0);
  for (const r of results) expect(r.vectors, r.graph_id).toBe(r.actual);
}

async function vectorsOf(graphId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT vectors FROM semantic_state WHERE graph_id = ?").bind(graphId).first<{ vectors: number }>();
  if (!row) throw new Error("no state row");
  return row.vectors;
}

function section(vectorId: string, ordinal: number, hash = `h-${vectorId}`): SectionCommit["upserts"][number] {
  return { vectorId, ordinal, hash, members: 1, words: 3 };
}

function sectionCommit(over: Partial<SectionCommit> = {}): SectionCommit {
  return {
    graphId: G1,
    pageUuid: PAGE_A,
    upserts: [],
    deleteSectionIds: [],
    members: [],
    deleteRetiredIds: [],
    day: DAY,
    embedded: 0,
    ...over,
  };
}

interface Measured {
  sql: string;
  rowsRead: number;
  rowsWritten: number;
}

/** The real D1 binding, recording each statement's own meta (as graphs.test.ts and activity-log.test.ts do). */
function metered(): { db: D1Database; measured: Measured[] } {
  const measured: Measured[] = [];
  const record = <T extends D1Result>(sql: string, result: T): T => {
    measured.push({ sql, rowsRead: result.meta.rows_read, rowsWritten: result.meta.rows_written });
    return result;
  };
  const statement = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement =>
    ({
      bind: (...values: unknown[]) => statement(stmt.bind(...values), sql),
      run: async () => record(sql, await stmt.run()),
      all: async () => record(sql, await stmt.all()),
      first: async (column?: string) => {
        const row = (record(sql, await stmt.all()).results[0] ?? null) as Record<string, unknown> | null;
        return column === undefined || row === null ? row : row[column];
      },
    }) as unknown as D1PreparedStatement;
  return { db: { prepare: (sql: string) => statement(env.DB.prepare(sql), sql) } as unknown as D1Database, measured };
}

beforeEach(async () => {
  await env.DB.exec(
    "DELETE FROM semantic_sections; DELETE FROM semantic_retired_vectors; DELETE FROM semantic_dirty; DELETE FROM semantic_blocks; DELETE FROM semantic_state;",
  );
});

describe("migration 0010", () => {
  it("applies on a fresh database: the tables, columns, indexes and four triggers exist", async () => {
    const { results } = await env.DB.prepare(
      "SELECT type, name FROM sqlite_master WHERE name LIKE 'semantic_%' AND type IN ('table', 'index', 'trigger') ORDER BY type, name",
    ).all<{ type: string; name: string }>();
    const names = results.map((r) => `${r.type} ${r.name}`);
    for (const expected of [
      "table semantic_sections",
      "table semantic_dirty",
      "table semantic_retired_vectors",
      "index semantic_sections_graph_page",
      "index semantic_retired_graph",
      "index semantic_blocks_graph_section",
      "index semantic_blocks_graph_page",
      "index semantic_dirty_refused",
      "trigger semantic_sections_count_insert",
      "trigger semantic_sections_count_delete",
      "trigger semantic_retired_count_insert",
      "trigger semantic_retired_count_delete",
    ]) {
      expect(names).toContain(expected);
    }
    const state = await lease(G1);
    const row = await env.DB.prepare("SELECT vectors, embeds_day, embeds_today, blocks_today FROM semantic_state WHERE graph_id = ?")
      .bind(state.graphId)
      .first();
    expect(row).toEqual({ vectors: 0, embeds_day: null, embeds_today: 0, blocks_today: 0 });
  });

  it("on 0008-era rows: retires every block vector with its graph, counts them, resets every state row", async () => {
    // Rebuild the semantic tables as 0002 and 0003 left them, holding rows the 0008-era Worker wrote.
    await env.DB.exec(
      "DROP TABLE semantic_sections; DROP TABLE semantic_dirty; DROP TABLE semantic_retired_vectors; DROP TABLE semantic_blocks; DROP TABLE semantic_state;",
    );
    await run(migration("0002_"));
    await run(migration("0003_"));
    await env.DB.prepare(
      `INSERT INTO semantic_state (graph_id, epoch, t, pending_t, cursor, last_uuid, status, error, lease_until, indexed_at)
       VALUES (?, 'ep-1', 42, 40, 'cur-1', 'uuid-1', 'ready', NULL, 7, '2026-12-01T00:00:00Z'),
              (?, 'ep-2', NULL, 9, 'cur-2', 'uuid-2', 'error', 'zz failed', 0, NULL),
              (?, NULL, NULL, NULL, NULL, NULL, 'building', NULL, 0, NULL)`,
    )
      .bind(G1, G2, G3)
      .run();
    await seedBlocks(G1, PAGE_A, 30, "g1a");
    await seedBlocks(G1, PAGE_B, 5, "g1b");
    await seedBlocks(G2, PAGE_A, 12, "g2a");
    const before = await env.DB.prepare("SELECT * FROM semantic_blocks ORDER BY vector_id").all();
    const blocksBefore = await env.DB.prepare("SELECT graph_id, blocks FROM semantic_state ORDER BY graph_id").all();
    expect(blocksBefore.results).toEqual([
      { graph_id: G1, blocks: 35 },
      { graph_id: G2, blocks: 12 },
      { graph_id: G3, blocks: 0 },
    ]);

    const cost: { query: string; rowsRead: number; rowsWritten: number }[] = [];
    for (const query of migration("0010_")) {
      const { meta } = await env.DB.prepare(query).run();
      cost.push({ query, rowsRead: meta.rows_read, rowsWritten: meta.rows_written });
    }
    // The copy writes each retired row and its two index entries (primary key, graph_id), and nothing
    // else: the counting triggers are created after it, so it never writes a state row per block.
    // @cloudflare/vitest-plugin keeps a statement's leading comment lines, which vitest-pool-workers dropped.
    const copy = cost.find((c) => /^(\s*--.*\n)*\s*INSERT INTO semantic_retired_vectors/.test(c.query));
    console.log(`migration 0010 copy of 47 rows: read ${copy?.rowsRead}, written ${copy?.rowsWritten}`);
    expect(copy?.rowsWritten).toBe(47 * 3);
    // The whole migration, per stored block (spec 5.4): the copy's 3, and 1 for each of the two new
    // indexes on semantic_blocks, which D1 bills as rows written. 5 a block, so about 53k rows for the
    // 10.6k blocks stored on 2026-12-18, over half of one day's 100k: the rest is a few state rows.
    const written = cost.reduce((n, c) => n + c.rowsWritten, 0);
    console.log(`migration 0010 in all, 47 rows: written ${written}; ${cost.filter((c) => c.rowsWritten > 0).map((c) => `${c.query.slice(0, 40).replace(/\s+/g, " ")}=${c.rowsWritten}`).join("; ")}`);
    expect(written).toBeGreaterThanOrEqual(47 * 5);
    expect(written).toBeLessThanOrEqual(47 * 5 + 30);

    // Every block vector_id is retired, with its own graph, and nothing else is.
    const retired = await env.DB.prepare(
      `SELECT count(*) AS n FROM semantic_retired_vectors r
       JOIN semantic_blocks b ON b.vector_id = r.vector_id AND b.graph_id = r.graph_id`,
    ).first<{ n: number }>();
    const retiredAll = await env.DB.prepare("SELECT count(*) AS n FROM semantic_retired_vectors").first<{ n: number }>();
    expect(retired?.n).toBe(47);
    expect(retiredAll?.n).toBe(47);
    // vectors is the retired count; blocks is unchanged; every row reads restart()'s values.
    const { results } = await env.DB.prepare("SELECT * FROM semantic_state ORDER BY graph_id").all<Record<string, unknown>>();
    const restarted = { epoch: null, t: null, pending_t: null, cursor: null, last_uuid: null, status: "building", error: null };
    expect(results).toEqual([
      { graph_id: G1, ...restarted, lease_until: 7, indexed_at: "2026-12-01T00:00:00Z", blocks: 35, vectors: 35, embeds_day: null, embeds_today: 0, blocks_today: 0 },
      { graph_id: G2, ...restarted, lease_until: 0, indexed_at: null, blocks: 12, vectors: 12, embeds_day: null, embeds_today: 0, blocks_today: 0 },
      { graph_id: G3, ...restarted, lease_until: 0, indexed_at: null, blocks: 0, vectors: 0, embeds_day: null, embeds_today: 0, blocks_today: 0 },
    ]);
    // The block rows are as they were, with section_vector_id null everywhere.
    const after = await env.DB.prepare("SELECT * FROM semantic_blocks ORDER BY vector_id").all<Record<string, unknown>>();
    expect(after.results.map(({ section_vector_id, ...rest }) => rest)).toEqual(before.results);
    expect(after.results.every((r) => r.section_vector_id === null)).toBe(true);
    await expectExactVectors();
    // The triggers count from here, not twice: one more retired row adds one.
    await retire(G2, "g2-new");
    expect(await vectorsOf(G2)).toBe(13);
    await expectExactVectors();
  });
});

describe("vector counter triggers", () => {
  it("vectors stays exact through a section insert, an ordinal replacement, a dropped ordinal, a retired delete and a mixed batch", async () => {
    await lease(G1);
    await lease(G2);
    await retire(G1, "r1");
    await retire(G1, "r2");
    await retire(G1, "r3");
    await retire(G2, "r9");
    expect(await vectorsOf(G1)).toBe(3);
    await expectExactVectors();

    // Section insert.
    await store().commitSections(sectionCommit({ upserts: [section("s0", 0), section("s1", 1)], embedded: 2 }));
    expect(await vectorsOf(G1)).toBe(5);
    await expectExactVectors();
    // An upsert that replaces an ordinal changes nothing.
    await store().commitSections(sectionCommit({ upserts: [section("s1", 1, "h-new")], embedded: 1 }));
    expect(await vectorsOf(G1)).toBe(5);
    expect((await store().pageSections(G1, PAGE_A)).map((s) => s.hash)).toEqual(["h-s0", "h-new"]);
    await expectExactVectors();
    // A dropped ordinal.
    await store().commitSections(sectionCommit({ deleteSectionIds: ["s1"] }));
    expect(await vectorsOf(G1)).toBe(4);
    await expectExactVectors();
    // A retired delete.
    await store().commitSections(sectionCommit({ deleteRetiredIds: ["r1"] }));
    expect(await vectorsOf(G1)).toBe(3);
    await expectExactVectors();
    // All four in one batch: insert s2, replace s0, drop s5 (inserted first), retire r2 and r3.
    await store().commitSections(sectionCommit({ upserts: [section("s5", 5)] }));
    expect(await vectorsOf(G1)).toBe(4);
    await store().commitSections(
      sectionCommit({ upserts: [section("s2", 2), section("s0", 0, "h-again")], deleteSectionIds: ["s5"], deleteRetiredIds: ["r2", "r3"] }),
    );
    expect(await vectorsOf(G1)).toBe(2);
    expect(await vectorsOf(G2)).toBe(1);
    await expectExactVectors();
    // commit() deletes sections and retired rows too, scoped to its graph.
    await retire(G1, "r4");
    await store().commit({
      upserts: [],
      deleteVectorIds: [],
      deleteSectionIds: ["s2", "r9"],
      deleteRetiredIds: ["r4", "r9"],
      state: { ...initialState(G1) },
    });
    expect(await vectorsOf(G1)).toBe(1);
    expect(await vectorsOf(G2)).toBe(1);
    await expectExactVectors();
  });

  it("a section or retired insert without a state row aborts", async () => {
    await expect(store().commitSections(sectionCommit({ upserts: [section("s0", 0)] }))).rejects.toThrow(/semantic_state/);
    await expect(retire(G1, "r1")).rejects.toThrow(/semantic_state/);
    const n = await env.DB.prepare(
      "SELECT (SELECT count(*) FROM semantic_sections) + (SELECT count(*) FROM semantic_retired_vectors) AS n",
    ).first<{ n: number }>();
    expect(n?.n).toBe(0);
  });
});

describe("SemanticStore section primitives", () => {
  it("commit marks pages dirty; dirtyPages skips refused pages and honours its limit; re-marking clears refused only for a page a row left", async () => {
    const state = await lease(G1);
    await lease(G2);
    const pages = Array.from({ length: 12 }, (_, i) => `p-${String(i).padStart(2, "0")}`);
    await store().commit({ upserts: [], deleteVectorIds: [], dirty: pages, state });
    await store().commit({ upserts: [], deleteVectorIds: [], dirty: ["p-other"], state: { ...state, graphId: G2 } });
    expect(await store().dirtyPages(G1, 100)).toEqual(pages);
    expect(await store().dirtyPages(G1, 5)).toEqual(pages.slice(0, 5));
    // A re-send of the same marks is a no-op.
    await store().commit({ upserts: [], deleteVectorIds: [], dirty: pages.slice(0, 2), state });
    expect(await store().dirtyPages(G1, 100)).toEqual(pages);

    await store().refusePage(G1, "p-00", "page has 3,001 indexed blocks; the limit is 3,000", []);
    await store().refusePage(G1, "p-01", "zz reason", []);
    // Refusing again (a re-send) succeeds and keeps the page refused.
    await store().refusePage(G1, "p-01", "zz reason", []);
    expect(await store().dirtyPages(G1, 5)).toEqual(pages.slice(2, 7));
    expect(await store().sectionCounts(G1)).toEqual({ vectors: 0, pending: 10, refused: 2, refusedPage: { pageUuid: "p-00", reason: "page has 3,001 indexed blocks; the limit is 3,000" } });
    const refused = await env.DB.prepare("SELECT refused FROM semantic_dirty WHERE graph_id = ? AND page_uuid = 'p-00'")
      .bind(G1)
      .first<{ refused: string }>();
    expect(refused?.refused).toBe("page has 3,001 indexed blocks; the limit is 3,000");

    // Marking a refused page dirty again keeps its reason (an edit can't bring it under the limit);
    // marking it as a page a row left (`shrunk`) clears it.
    await store().commit({ upserts: [], deleteVectorIds: [], dirty: ["p-00"], state });
    expect(await store().dirtyPages(G1, 100)).toEqual(pages.slice(2));
    await store().commit({ upserts: [], deleteVectorIds: [], dirty: ["p-00"], shrunk: ["p-00"], state });
    expect(await store().dirtyPages(G1, 100)).toEqual(["p-00", ...pages.slice(2)]);
    expect(await store().sectionCounts(G1)).toEqual({ vectors: 0, pending: 11, refused: 1, refusedPage: { pageUuid: "p-01", reason: "zz reason" } });
    expect(await store().dirtyPages(G2, 100)).toEqual(["p-other"]);
  });

  it("refusePage deletes the page's section and retired rows it is given, in its own graph only", async () => {
    await lease(G1);
    await lease(G2);
    await retire(G1, "r1");
    await retire(G2, "r2");
    await store().commitSections(sectionCommit({ upserts: [section("s0", 0), section("s1", 1)] }));
    await store().refusePage(G1, PAGE_A, "zz reason", ["s0", "s1", "r1", "r2"]);
    expect(await store().pageSections(G1, PAGE_A)).toEqual([]);
    expect(await store().retiredIn(G1, ["r1"])).toEqual([]);
    expect(await store().retiredIn(G2, ["r2"])).toEqual(["r2"]);
    // Another graph's retired id is not this graph's.
    expect(await store().retiredIn(G1, ["r2"])).toEqual([]);
    expect(await vectorsOf(G1)).toBe(0);
    expect(await store().sectionCounts(G1)).toEqual({ vectors: 0, pending: 0, refused: 1, refusedPage: { pageUuid: PAGE_A, reason: "zz reason" } });
    await expectExactVectors();
  });

  it("pendingReady is false while an unrefused dirty row exists, and true with only refused rows or none", async () => {
    const state = await lease(G1);
    await lease(G2);
    expect(await store().pendingReady(G1)).toBe(true);
    await store().commit({ upserts: [], deleteVectorIds: [], dirty: [PAGE_A, PAGE_B], state });
    await store().commit({ upserts: [], deleteVectorIds: [], dirty: [PAGE_A], state: { ...state, graphId: G2 } });
    expect(await store().pendingReady(G1)).toBe(false);
    await store().refusePage(G1, PAGE_A, "zz reason", []);
    expect(await store().pendingReady(G1)).toBe(false);
    await store().refusePage(G1, PAGE_B, "zz reason", []);
    expect(await store().pendingReady(G1)).toBe(true);
    // Another graph's pending row does not count.
    expect(await store().pendingReady(G2)).toBe(false);
  });

  it("commitSections finishes a page: sections, member ids, retired and dirty deletes, and today's embeds", async () => {
    const state = await lease(G1);
    await seedBlocks(G1, PAGE_A, 4, "g1a");
    await retire(G1, "g1a-v00001");
    await retire(G1, "g1a-v00002");
    await store().commit({ upserts: [], deleteVectorIds: [], dirty: [PAGE_A, PAGE_B], state });
    expect(await store().retiredIn(G1, ["g1a-v00001", "g1a-v00002", "g1a-v00003", "nope"])).toEqual(["g1a-v00001", "g1a-v00002"]);

    await store().commitSections(
      sectionCommit({
        upserts: [section("s0", 0), section("s1", 1)],
        members: [
          { sectionVectorId: "s0", uuids: ["g1a-b00001", "g1a-b00002"] },
          { sectionVectorId: "s1", uuids: ["g1a-b00003"] },
        ],
        deleteRetiredIds: ["g1a-v00001", "g1a-v00002"],
        embedded: 2,
      }),
    );
    const rows = await store().pageRows(G1, PAGE_A);
    expect(rows.map((r) => [r.uuid, r.sectionVectorId])).toEqual([
      ["g1a-b00001", "s0"],
      ["g1a-b00002", "s0"],
      ["g1a-b00003", "s1"],
      ["g1a-b00004", null],
    ]);
    expect(rows[0]).toMatchObject({ graphId: G1, pageId: PAGE_A, pageTitle: "zz page", breadcrumb: [], text: "zz text 1", tags: [] });
    expect(await store().pageSections(G1, PAGE_A)).toEqual([
      { vectorId: "s0", ordinal: 0, hash: "h-s0", members: 1, words: 3 },
      { vectorId: "s1", ordinal: 1, hash: "h-s1", members: 1, words: 3 },
    ]);
    expect(await store().retiredIn(G1, ["g1a-v00001", "g1a-v00002"])).toEqual([]);
    expect(await store().dirtyPages(G1, 10)).toEqual([PAGE_B]);
    expect(await store().embedsToday(DAY)).toBe(2);
    expect(await store().vectorTotal()).toBe(2);
    await expectExactVectors();

    // A re-send of the same commit is a no-op for the tables (the embeds are counted again).
    const tables = async () =>
      Promise.all([store().pageSections(G1, PAGE_A), store().pageRows(G1, PAGE_A), store().dirtyPages(G1, 10), store().vectorTotal()]);
    const once = await tables();
    await store().commitSections(
      sectionCommit({
        upserts: [section("s0", 0), section("s1", 1)],
        members: [
          { sectionVectorId: "s0", uuids: ["g1a-b00001", "g1a-b00002"] },
          { sectionVectorId: "s1", uuids: ["g1a-b00003"] },
        ],
        deleteRetiredIds: ["g1a-v00001", "g1a-v00002"],
      }),
    );
    expect(await tables()).toEqual(once);
  });

  it("commitSections gives the same result whatever the order of its upserts and member lists (swap, chain, reversed)", async () => {
    const final = async (over: Partial<SectionCommit>) => {
      await env.DB.exec("DELETE FROM semantic_sections; DELETE FROM semantic_blocks; DELETE FROM semantic_state;");
      await lease(G1);
      await seedBlocks(G1, PAGE_A, 3, "g1a");
      // Start: b1 in s0, b2 in s1, b3 in s2.
      await store().commitSections(
        sectionCommit({
          upserts: [section("s0", 0), section("s1", 1), section("s2", 2)],
          members: [
            { sectionVectorId: "s0", uuids: ["g1a-b00001"] },
            { sectionVectorId: "s1", uuids: ["g1a-b00002"] },
            { sectionVectorId: "s2", uuids: ["g1a-b00003"] },
          ],
        }),
      );
      await store().commitSections(sectionCommit(over));
      return {
        sections: await store().pageSections(G1, PAGE_A),
        members: (await store().pageRows(G1, PAGE_A)).map((r) => [r.uuid, r.sectionVectorId]),
        vectors: await vectorsOf(G1),
      };
    };
    // A chain (b1 -> s1, b2 -> s2, b3 -> s0) with every section rewritten, in request order and reversed.
    const chain = {
      upserts: [section("s0", 0, "x0"), section("s1", 1, "x1"), section("s2", 2, "x2")],
      members: [
        { sectionVectorId: "s1", uuids: ["g1a-b00001"] },
        { sectionVectorId: "s2", uuids: ["g1a-b00002"] },
        { sectionVectorId: "s0", uuids: ["g1a-b00003"] },
      ],
    };
    const forward = await final(chain);
    expect(forward.members).toEqual([
      ["g1a-b00001", "s1"],
      ["g1a-b00002", "s2"],
      ["g1a-b00003", "s0"],
    ]);
    expect(forward.sections.map((s) => s.hash)).toEqual(["x0", "x1", "x2"]);
    expect(forward.vectors).toBe(3);
    expect(await final({ upserts: [...chain.upserts].reverse(), members: [...chain.members].reverse() })).toEqual(forward);
    // A swap of two members' sections.
    const swap = await final({
      members: [
        { sectionVectorId: "s1", uuids: ["g1a-b00001"] },
        { sectionVectorId: "s0", uuids: ["g1a-b00002"] },
      ],
    });
    expect(swap.members).toEqual([
      ["g1a-b00001", "s1"],
      ["g1a-b00002", "s0"],
      ["g1a-b00003", "s2"],
    ]);
  });

  it("commitSections is atomic: a failing statement at the end of its batch leaves every table as it was", async () => {
    const state = await lease(G1);
    await seedBlocks(G1, PAGE_A, 2, "g1a");
    await retire(G1, "g1a-v00001");
    await store().commit({ upserts: [], deleteVectorIds: [], dirty: [PAGE_A], state });
    await store().commitSections(sectionCommit({ upserts: [section("s9", 9)] }));
    const snapshot = async () => {
      const out: unknown[] = [];
      for (const t of ["semantic_sections", "semantic_retired_vectors", "semantic_dirty", "semantic_blocks", "semantic_state"]) {
        out.push((await env.DB.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all()).results);
      }
      return out;
    };
    const before = await snapshot();
    // The real binding, with one failing statement appended to whatever batch it is given.
    const failing = {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: (statements: D1PreparedStatement[]) =>
        env.DB.batch([...statements, env.DB.prepare("INSERT INTO semantic_no_such_table VALUES (1)")]),
    } as unknown as D1Database;
    await expect(
      store(failing).commitSections(
        sectionCommit({
          upserts: [section("s0", 0)],
          deleteSectionIds: ["s9"],
          members: [{ sectionVectorId: "s0", uuids: ["g1a-b00001", "g1a-b00002"] }],
          deleteRetiredIds: ["g1a-v00001"],
          embedded: 1,
        }),
      ),
    ).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
  });

  it("embedsToday sums today's counts across graphs and ignores another day's", async () => {
    await lease(G1);
    await lease(G2);
    await lease(G3);
    await store().commitSections(sectionCommit({ graphId: G1, day: "2026-12-17", embedded: 3990 }));
    expect(await store().embedsToday("2026-12-17")).toBe(3990);
    expect(await store().embedsToday(DAY)).toBe(0);
    // A new day starts G1's count afresh; G2 adds to today's; G3 keeps yesterday's.
    await store().commitSections(sectionCommit({ graphId: G3, day: "2026-12-17", embedded: 7 }));
    await store().commitSections(sectionCommit({ graphId: G1, day: DAY, embedded: 20 }));
    await store().commitSections(sectionCommit({ graphId: G2, day: DAY, embedded: 5 }));
    await store().commitSections(sectionCommit({ graphId: G2, day: DAY, embedded: 6 }));
    expect(await store().embedsToday(DAY)).toBe(31);
    expect(await store().embedsToday("2026-12-17")).toBe(7);
  });

  it(`sectionCounts reports pending pages up to ${PENDING_PAGES_SHOWN + 1}: 100, then 101, and 101 past it`, async () => {
    expect(PENDING_PAGES_SHOWN).toBe(100);
    const state = await lease(G1);
    const page = (i: number) => `p-${String(i).padStart(4, "0")}`;
    const mark = (from: number, to: number) =>
      store().commit({ upserts: [], deleteVectorIds: [], dirty: Array.from({ length: to - from }, (_, i) => page(from + i)), state });
    await mark(0, 100);
    await retire(G1, "r1");
    expect(await store().sectionCounts(G1)).toEqual({ vectors: 1, pending: 100, refused: 0, refusedPage: null });
    await mark(100, 101);
    expect(await store().sectionCounts(G1)).toEqual({ vectors: 1, pending: 101, refused: 0, refusedPage: null });
    await mark(101, 150);
    expect(await store().sectionCounts(G1)).toEqual({ vectors: 1, pending: 101, refused: 0, refusedPage: null });
    expect(await store().sectionCounts(G2)).toEqual({ vectors: 0, pending: 0, refused: 0, refusedPage: null });
  });

  it("vectorTotal sums vectors across graphs, and the block count is unchanged by sections", async () => {
    await lease(G1);
    await lease(G2);
    expect(await store().vectorTotal()).toBe(0);
    await retire(G1, "r1");
    await retire(G2, "r2");
    await store().commitSections(sectionCommit({ graphId: G2, upserts: [section("s0", 0)] }));
    expect(await store().vectorTotal()).toBe(3);
    expect(await store().counts(G1)).toEqual({ graph: 0, total: 0 });
  });
});

describe("cost (D1 meta)", () => {
  it("pageRows reads only its page; dirtyPages at most its limit; pendingReady 1; vectorTotal one row per state row", async () => {
    const state = await lease(G1);
    await lease(G2);
    await lease(G3);
    await seedBlocks(G1, PAGE_A, 3000, "big");
    await seedBlocks(G1, PAGE_B, 50, "small");
    await store().commit({ upserts: [], deleteVectorIds: [], dirty: Array.from({ length: 30 }, (_, i) => `p-${String(i).padStart(2, "0")}`), state });
    await store().commitSections(sectionCommit({ upserts: Array.from({ length: 20 }, (_, i) => section(`sa${i}`, i)) }));
    await store().commitSections(sectionCommit({ pageUuid: PAGE_B, upserts: [section("sb0", 0), section("sb1", 1)] }));
    await env.DB.prepare(
      `INSERT INTO semantic_retired_vectors (vector_id, graph_id)
       WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < 199) SELECT 'r' || i, ? FROM k`,
    )
      .bind(G1)
      .run();

    const { db, measured } = metered();
    const s = store(db);
    expect(await s.pageRows(G1, PAGE_B)).toHaveLength(50);
    expect(await s.dirtyPages(G1, 10)).toHaveLength(10);
    expect(await s.pendingReady(G1)).toBe(false);
    expect(await s.vectorTotal()).toBe(222);
    expect(await s.embedsToday(DAY)).toBe(0);
    expect(await s.pageSections(G1, PAGE_B)).toHaveLength(2);
    expect(await s.retiredIn(G1, ["r3", "r4", "nope"])).toEqual(["r3", "r4"]);
    console.log(`stage 2 cost: ${measured.map((m) => `${m.rowsRead}/${m.rowsWritten}`).join(" ")}`);
    // pageRows and pageSections read their own page's rows (50 and 2) beside 3,000 and 20 on another
    // page; dirtyPages its limit; pendingReady 1; the sums one row per state row (3). retiredIn reads
    // per id asked (3 ids against 200 retired rows): the json_each values and the primary-key probes.
    expect(measured.map((m) => m.rowsRead)).toEqual([50, 10, 1, 3, 3, 2, 8]);
    expect(measured.every((m) => m.rowsWritten === 0)).toBe(true);
  });

  it("the section and retired deletes go by primary key: a page's deletes read per id, not the graph's rows", async () => {
    const state = await lease(G1);
    await env.DB.prepare(
      `INSERT INTO semantic_retired_vectors (vector_id, graph_id)
       WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM k WHERE i < 199) SELECT 'r' || i, ? FROM k`,
    )
      .bind(G1)
      .run();
    await store().commitSections(sectionCommit({ upserts: Array.from({ length: 200 }, (_, i) => section(`s${i}`, i)) }));
    const measured: { sql: string; rowsRead: number }[] = [];
    const db = {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        const results = await env.DB.batch(statements);
        for (const r of results) measured.push({ sql: "", rowsRead: r.meta.rows_read });
        return results;
      },
    } as unknown as D1Database;
    await store(db).refusePage(G1, PAGE_A, "zz reason", ["s1", "r1"]);
    await store(db).commit({ upserts: [], deleteVectorIds: [], deleteSectionIds: ["s2"], deleteRetiredIds: ["r2"], state });
    await store(db).commitSections(sectionCommit({ deleteSectionIds: ["s3"], deleteRetiredIds: ["r3"] }));
    console.log(`stage 2 delete cost: ${measured.map((m) => m.rowsRead).join(" ")}`);
    // Every statement in these batches reads a handful of rows, never the graph's 400 vector rows.
    expect(Math.max(...measured.map((m) => m.rowsRead))).toBeLessThan(20);
    expect(await vectorsOf(G1)).toBe(394);
    await expectExactVectors();
  });
});
