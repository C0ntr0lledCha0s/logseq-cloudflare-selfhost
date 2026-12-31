import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import committedManifest from "../tools-manifest.json";
import openapi from "../vendor/openapi.json";
import { GraphStore } from "../src/graphs";
import { createConnector } from "../src/index";
import { mcpHandler } from "../src/mcp";
import { ConfigError } from "../src/config";
import {
  DAILY_EMBED_CHUNKS,
  DAILY_SECTION_BLOCKS,
  DEFAULT_HALF_LIFE_DAYS,
  DIMENSIONS,
  MEMBER_EMBEDS_PER_SEARCH,
  MEMBER_EMBED_CHARS,
  ORPHAN_BATCH,
  PAGES_PER_RUN,
  REFERENCE_COUNT_CAP,
  SIGNALS_LIMIT,
  KEYWORD_TERMS,
  KEYWORD_TERM_MATCHES,
  PAGE_SIZE,
  PENDING_PAGES_SHOWN,
  RANKED_QUERY_WORDS,
  SECTION_PAGE_ROWS,
  SHORT_BLOCK_WEIGHT,
  type SemanticBindings,
  semanticBindings,
  workersAiEmbedder,
  VECTORIZE_DELETE_IDS,
} from "../src/semantic/config";
import { documentText, parseFeedPage, toDocument, vectorId } from "../src/semantic/document";
import { DAILY_BLOCKS_ERROR, DAILY_BUDGET_ERROR, SECTIONS_PAUSED_ERROR, SECTION_RETRY_MS, runIndexer } from "../src/semantic/indexer";
import {
  type MemoryOptions,
  type RankingSignal,
  STOPWORDS,
  applyMemoryRanking,
  contentWords,
  distinctiveTerms,
  memoryFactors,
  mergeKeywordLists,
  phraseFirst,
  pickMember,
  wordCount,
} from "../src/semantic/ranking";
import { reciprocalRankFusion } from "../src/semantic/rrf";
import { DOCUMENT_CHARS } from "../src/semantic/sections";
import { ORPHANED_ERROR, SemanticStore, type StoredBlock } from "../src/semantic/store";
import { REFUSED_PAGE_FIX } from "../src/tools/semantic-search";
import { type OpenApiSpec, SEMANTIC_TOOLS, graphOperations } from "../src/tools/spec.mjs";
import {
  CraftedEmbedder,
  FakeEmbedder,
  FakeGraph,
  type FakeSignals,
  FakeVectorIndex,
  axis,
  fakeEmbed,
  fakeSync,
  nextUuid,
  sectionTexts,
  unitAt,
} from "./semantic-fakes";

const ORIGIN = "https://mcp.example.com";
const WORK_ID = "11111111-1111-1111-1111-111111111111";
const HOME_ID = "33333333-3333-3333-3333-333333333333";
const WORK_TOKEN = "logseq_pat_WorkToken123";
const HOME_TOKEN = "logseq_pat_HomeToken789";

let work: FakeGraph;
let home: FakeGraph;
let embedder: FakeEmbedder;
let index: FakeVectorIndex;
let consoleSpies: MockInstance[];

function graphs(): GraphStore {
  return new GraphStore(env.DB, env.GRAPH_TOKEN_KEY);
}

function semanticStore(): SemanticStore {
  return new SemanticStore(env.DB);
}

function bindings(maxVectors = 10_000, dailySectionBlocks = DAILY_SECTION_BLOCKS): SemanticBindings {
  return { embedder, index, maxVectors, dailySectionBlocks };
}

function testEnv(overrides: Partial<Env> = {}): Env {
  return { ...env, SYNC: fakeSync([work, home]), ...overrides } as Env;
}

/** The env a deploy with semantic search renders: AI, VECTORIZE and the cap, backed by the fakes. */
function semanticEnv(maxVectors = "10000", dailySectionBlocks?: string): Env {
  const ai = {
    run: async (_model: string, input: { text: string[] }) => ({
      shape: [input.text.length, DIMENSIONS],
      data: await embedder.embed(input.text),
    }),
  } as unknown as Ai;
  return testEnv({
    AI: ai,
    VECTORIZE: index as unknown as Vectorize,
    SEMANTIC_MAX_VECTORS: maxVectors,
    ...(dailySectionBlocks === undefined ? {} : { SEMANTIC_DAILY_SECTION_BLOCKS: dailySectionBlocks }),
  });
}

function run(maxVectors?: number, e: Env = testEnv()) {
  return runIndexer({ env: e, graphs: graphs(), store: semanticStore(), bindings: bindings(maxVectors) });
}

async function runUntilReady(graphId = WORK_ID, maxRuns = 20): Promise<number> {
  for (let i = 1; i <= maxRuns; i++) {
    await run();
    await expireLeases();
    if ((await semanticStore().state(graphId))?.status === "ready") return i;
  }
  throw new Error("index never became ready");
}

/** Leases outlive a test's back-to-back runs; the real cron is a minute apart. */
async function expireLeases(): Promise<void> {
  await env.DB.exec("UPDATE semantic_state SET lease_until = 0");
}

async function rows(graphId = WORK_ID): Promise<{ block_uuid: string; tags: string; hash: string }[]> {
  const { results } = await env.DB.prepare("SELECT block_uuid, tags, hash FROM semantic_blocks WHERE graph_id = ? ORDER BY block_uuid")
    .bind(graphId)
    .all<{ block_uuid: string; tags: string; hash: string }>();
  return results;
}

/** Each state row's block count (migration 0003's triggers) equals its graph's rows. */
async function expectExactCounts(): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT graph_id, blocks, (SELECT count(*) FROM semantic_blocks b WHERE b.graph_id = s.graph_id) AS actual
     FROM semantic_state s`,
  ).all<{ graph_id: string; blocks: number; actual: number }>();
  for (const r of results) expect(r.blocks, r.graph_id).toBe(r.actual);
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM graphs; DELETE FROM semantic_sections; DELETE FROM semantic_retired_vectors; DELETE FROM semantic_dirty; DELETE FROM semantic_blocks; DELETE FROM semantic_state;");
  work = new FakeGraph(WORK_ID, WORK_TOKEN);
  home = new FakeGraph(HOME_ID, HOME_TOKEN);
  embedder = new FakeEmbedder();
  index = new FakeVectorIndex();
  await graphs().add({
    alias: "work", graphId: WORK_ID, graphName: "Work", mode: "write", permission: "both", expiresAt: null, token: WORK_TOKEN,
  });
  consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
});

afterEach(() => {
  for (const spy of consoleSpies) spy.mockRestore();
});

function logged(): string[] {
  return consoleSpies.flatMap((s) => s.mock.calls).map((args) => args.map(String).join(" "));
}

/**
 * A block alone on a new page titled `pageTitle` (with `pageId`'s tags and signals), so it is a section
 * of its own, and `crafted` answers that section's text with a vector at exactly `cos` to the query's
 * axis 0 (a given vector as it is; null: orthogonal, never found by meaning), and the block's document, which
 * search embeds to re-rank a section's members, with the same vector. The index embeds sections, so blocks sharing a page
 * would share one vector.
 */
function craftedBlock(
  crafted: CraftedEmbedder,
  pageTitle: string,
  pageId: string,
  text: string,
  cos: number | number[] | null,
  opts: { signals?: FakeSignals; tags?: string[] } = {},
): string {
  const page = work.pages.get(pageId);
  const own = work.addPage(pageTitle, [...(page?.tags ?? [])]);
  if (page?.signals) work.setSignals(own, page.signals);
  const [section] = sectionTexts(pageTitle, [{ uuid: "x", breadcrumb: [], text }]);
  const vector = cos === null ? axis(2) : Array.isArray(cos) ? cos : unitAt(cos);
  crafted.vectors.set(section, vector);
  // Search re-ranks a section's members by their block documents: the same vector, as the block is alone.
  crafted.vectors.set(documentText({ pageTitle, breadcrumb: [], text }), vector);
  return work.addBlock(own, text, opts);
}

/** The page a fake block is on now. */
function pageOf(uuid: string): string {
  return work.blocks.get(uuid)!.pageId;
}

describe("documents", () => {
  it("joins page, breadcrumb and text, cutting long ancestors and long documents", () => {
    expect(documentText({ pageTitle: "Projects", breadcrumb: ["Roadmap", "Q3"], text: "Ship v2" })).toBe(
      "Projects > Roadmap > Q3 > Ship v2",
    );
    const long = documentText({ pageTitle: "P", breadcrumb: ["x".repeat(500)], text: "y".repeat(5000) });
    expect(long.startsWith(`P > ${"x".repeat(120)}… > y`)).toBe(true);
    expect(long).toHaveLength(1500);
  });

  it("marks a block private when any inherited tag is 'private' in any case", async () => {
    const block = { uuid: "u", pageId: "p", pageTitle: "P", breadcrumb: [], text: "t" };
    expect((await toDocument(WORK_ID, { ...block, tags: ["PriVate"] })).private).toBe(true);
    expect((await toDocument(WORK_ID, { ...block, tags: ["privately", "work"] })).private).toBe(false);
  });

  it("derives a stable 32-character vector id per graph and block", async () => {
    const a = await vectorId(WORK_ID, "b1");
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(await vectorId(WORK_ID, "b1")).toBe(a);
    expect(await vectorId(HOME_ID, "b1")).not.toBe(a);
  });

  it("reads the feed's last page, whose next-cursor is null as the sync server sends it", () => {
    // JSON as patch 0014 serialises a last page: Clojure nil becomes null, not a missing key.
    const last = JSON.parse('{"blocks":[],"removed":[],"next-cursor":null,"epoch":"e","t":7}');
    expect(parseFeedPage(last)).toEqual({ epoch: "e", t: 7, blocks: [], removed: [], nextCursor: null });
    expect(parseFeedPage({ ...last, "next-cursor": "c" }).nextCursor).toBe("c");
  });

  it("rejects a feed page of the wrong shape", () => {
    const ok = { epoch: "e", t: 1, blocks: [], removed: [], "next-cursor": null };
    expect(() => parseFeedPage(ok)).not.toThrow();
    expect(() => parseFeedPage({ ...ok, t: "1" })).toThrow(/unexpected shape/);
    expect(() => parseFeedPage({ ...ok, "next-cursor": 3 })).toThrow(/unexpected shape/);
    expect(() => parseFeedPage({ ...ok, blocks: [{ uuid: "u" }] })).toThrow(/malformed block/);
  });
});

describe("reciprocal rank fusion", () => {
  it("scores 1/(60+rank) summed over lists and ranks shared hits first", () => {
    const fused = reciprocalRankFusion({ semantic: ["a", "b", "c"], keyword: ["c", "d"] });
    // b and d tie on 1/62 and on best rank; b appeared first.
    expect(fused.map((f) => f.id)).toEqual(["c", "a", "b", "d"]);
    expect(fused[0].score).toBeCloseTo(1 / 63 + 1 / 61, 10);
    expect(fused[0].ranks).toEqual({ semantic: 3, keyword: 1 });
    expect(fused[1].ranks).toEqual({ semantic: 1 });
  });

  it("breaks ties by best rank, then by first appearance, and counts duplicates once", () => {
    const fused = reciprocalRankFusion({ semantic: ["x", "x", "y"], keyword: ["y", "x"] });
    expect(fused.map((f) => [f.id, f.ranks])).toEqual([
      ["x", { semantic: 1, keyword: 2 }],
      ["y", { semantic: 3, keyword: 1 }],
    ]);
    expect(reciprocalRankFusion({ a: ["p"], b: ["q"] }).map((f) => f.id)).toEqual(["p", "q"]);
  });
});

describe("ranking terms", () => {
  it("contentWords drops stopwords, short words and duplicates", () => {
    expect(contentWords("When is the car's warrant of fitness due?")).toEqual(["car", "warrant", "fitness", "due"]);
    // Two content words left after stopwords and short words: below RANKED_QUERY_WORDS.
    expect(contentWords("is it the WOF due")).toEqual(["wof", "due"]);
    expect(contentWords("is it the WOF due").length).toBeLessThan(RANKED_QUERY_WORDS);
    // Exact duplicates only: a plural is its own word.
    expect(contentWords("dashboard dashboards Dashboard")).toEqual(["dashboard", "dashboards"]);
    // Three characters is the minimum; two is dropped.
    expect(contentWords("gp vet tax")).toEqual(["vet", "tax"]);
    // Runs of any non-alphanumerics split words; digits are word characters.
    expect(contentWords("Q3-budget/2026 (draft)")).toEqual(["budget", "2026", "draft"]);
    // Letters outside ASCII are word characters, so a macron does not split a word.
    expect(contentWords("whānau hui at the marae")).toEqual(["whānau", "hui", "marae"]);
    expect(contentWords("")).toEqual([]);
    expect(contentWords("is it the")).toEqual([]);
  });

  it("distinctiveTerms keeps the three longest, ties by first appearance", () => {
    expect(KEYWORD_TERMS).toBe(3);
    // stock and level tie on 5 characters; stock appears first.
    expect(distinctiveTerms("stock level reporting dashboard")).toEqual(["reporting", "dashboard", "stock"]);
    // Reversed order: level now appears first, so it wins the tie.
    expect(distinctiveTerms("dashboard reporting level stock")).toEqual(["dashboard", "reporting", "level"]);
    expect(distinctiveTerms("When will the new hire start on the warehouse project?")).toEqual(["warehouse", "project", "start"]);
    expect(distinctiveTerms("kids dentist")).toEqual(["dentist", "kids"]);
    expect(distinctiveTerms("rego")).toEqual(["rego"]);
    expect(distinctiveTerms("is it the")).toEqual([]);
  });

  it("mergeKeywordLists keeps only uuids in 2 or more lists: list count decides before entry order; ties follow term order when the lists are swapped or reversed", () => {
    const r = (uuid: string) => ({ uuid, title: uuid, resource: "blocks" });
    const lists = (...ids: string[][]) => ids.map((l) => l.map(r));
    const ids = (merged: { uuid: string }[]) => merged.map((m) => m.uuid);
    expect(KEYWORD_TERM_MATCHES).toBe(2);
    // s is in two lists at rank 2; a and b are each in one list at rank 1, so they are left out.
    expect(ids(mergeKeywordLists(lists(["a", "s"], ["b", "s"], [])))).toEqual(["s"]);
    // t and s are each in two lists; t is in all three after the swap.
    const base = lists(["a", "s", "t"], ["b", "t", "s"], []);
    expect(ids(mergeKeywordLists(base))).toEqual(["s", "t"]);
    expect(ids(mergeKeywordLists([base[1], base[0], base[2]]))).toEqual(["t", "s"]);
    expect(ids(mergeKeywordLists([...base].reverse()))).toEqual(["t", "s"]);
    expect(ids(mergeKeywordLists(lists(["s", "t"], ["t"], ["t", "s"])))).toEqual(["t", "s"]);
    // A uuid repeated within one list counts once, so it is still a one-term match.
    expect(ids(mergeKeywordLists(lists(["a", "a", "s"], ["s"], [])))).toEqual(["s"]);
    // One term list alone, or none, merges to nothing.
    expect(ids(mergeKeywordLists(lists(["a", "b"])))).toEqual([]);
    // Pages and blocks are treated alike.
    const page = { uuid: "p", title: "p", resource: "pages" };
    expect(mergeKeywordLists([[page], [page], []])).toEqual([page]);
    // The merge is capped at 50.
    const many = Array.from({ length: 60 }, (_, i) => `u${String(i).padStart(2, "0")}`);
    const capped = ids(mergeKeywordLists(lists(many, many, [])));
    expect(capped).toHaveLength(50);
    expect(capped.at(-1)).toBe("u49");
    // A chain: each list's rank-1 entry is the next list's rank-2 entry.
    expect(ids(mergeKeywordLists(lists(["a", "b"], ["b", "c"], ["c", "a"])))).toEqual(["a", "b", "c"]);
    expect(ids(mergeKeywordLists(lists(["c", "a"], ["b", "c"], ["a", "b"])))).toEqual(["c", "a", "b"]);
    expect(mergeKeywordLists([])).toEqual([]);
  });

  it("phraseFirst puts the phrase list first, counts a shared uuid once at its phrase rank, and caps at 50", () => {
    const r = (uuid: string) => ({ uuid, title: uuid, resource: "blocks" });
    const ids = (merged: { uuid: string }[]) => merged.map((m) => m.uuid);
    expect(ids(phraseFirst(["p", "s"].map(r), ["a", "s", "b"].map(r)))).toEqual(["p", "s", "a", "b"]);
    expect(ids(phraseFirst([], ["a", "b"].map(r)))).toEqual(["a", "b"]);
    expect(ids(phraseFirst(["p"].map(r), []))).toEqual(["p"]);
    const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => r(`${prefix}${i}`));
    const capped = phraseFirst(many("p", 20), many("t", 50));
    expect(capped).toHaveLength(50);
    expect(capped.at(-1)?.uuid).toBe("t29");
  });

  it("wordCount counts the stored text on whitespace", () => {
    expect(wordCount("Dashboards")).toBe(1);
    expect(wordCount("Stock on hand")).toBe(3);
    expect(wordCount("  two   words ")).toBe(2);
    expect(wordCount("line one\nline\ttwo")).toBe(4);
    expect(wordCount("")).toBe(0);
    expect(wordCount("   ")).toBe(0);
  });

  it("the fake embedder uses the shared stopwords", () => {
    expect(STOPWORDS.size).toBeGreaterThan(0);
    for (const word of STOPWORDS) {
      expect(fakeEmbed(`dashboard ${word}`), word).toEqual(fakeEmbed("dashboard"));
    }
    // And a word outside the list does change the vector.
    expect(fakeEmbed("dashboard warehouse")).not.toEqual(fakeEmbed("dashboard"));
  });
});

describe("configuration", () => {
  it("is off without bindings, on with all three, and a config error with some", () => {
    expect(semanticBindings(testEnv())).toBeNull();
    expect(semanticBindings(semanticEnv())?.maxVectors).toBe(10_000);
    expect(() => semanticBindings(testEnv({ AI: {} as Ai }))).toThrow(ConfigError);
    expect(() => semanticBindings(testEnv({ VECTORIZE: {} as Vectorize, AI: {} as Ai }))).toThrow(/together/);
    expect(() => semanticBindings(semanticEnv("0"))).toThrow(/positive integer/);
    expect(() => semanticBindings(semanticEnv("1e3"))).toThrow(/positive integer/);
  });

  it("takes the daily section-write budget from SEMANTIC_DAILY_SECTION_BLOCKS: the default without it, 0 to pause, and a config error for anything else", () => {
    expect(semanticBindings(semanticEnv())?.dailySectionBlocks).toBe(DAILY_SECTION_BLOCKS);
    expect(semanticBindings(semanticEnv("10000", "0"))?.dailySectionBlocks).toBe(0);
    expect(semanticBindings(semanticEnv("10000", "1500"))?.dailySectionBlocks).toBe(1500);
    for (const bad of ["", "-1", "1.5", "1e3", "04", "many"]) {
      expect(() => semanticBindings(semanticEnv("10000", bad)), bad).toThrow("SEMANTIC_DAILY_SECTION_BLOCKS must be 0 (paused) or a positive integer");
    }
  });

  it("answers 500 to every request when the bindings are only half there", async () => {
    const connector = createConnector({ githubFetch: async () => new Response(null, { status: 599 }) });
    const res = await connector.fetch!(
      new Request(`${ORIGIN}/health`) as Request<unknown, IncomingRequestCfProperties>,
      testEnv({ VECTORIZE: index as unknown as Vectorize }),
      createExecutionContext(),
    );
    expect(res.status).toBe(500);
    expect(logged().join("\n")).toContain("semantic search needs AI, VECTORIZE and SEMANTIC_MAX_VECTORS together");
  });

  it("the Workers AI embedder checks the model's output shape", async () => {
    const ok = workersAiEmbedder({ run: async () => ({ data: [new Array(DIMENSIONS).fill(0)] }) } as unknown as Ai);
    expect(await ok.embed(["x"])).toHaveLength(1);
    const short = workersAiEmbedder({ run: async () => ({ data: [[1, 2]] }) } as unknown as Ai);
    await expect(short.embed(["x"])).rejects.toThrow(/unexpected shape/);
    const missing = workersAiEmbedder({ run: async () => ({ data: [] }) } as unknown as Ai);
    await expect(missing.embed(["x"])).rejects.toThrow(/unexpected shape/);
  });

  it("the indexer's feed is not a tool", () => {
    const spec = structuredClone(openapi) as unknown as OpenApiSpec;
    spec.paths["/api/v1/graphs/{graph-id}/block-changes"] = {
      get: {
        operationId: "listBlockChanges",
        parameters: [{ name: "graph-id", in: "path", required: true, schema: { type: "string" } }],
      },
    };
    expect(graphOperations(spec).map((op) => op.operationId)).not.toContain("listBlockChanges");
  });
});

describe("indexer", () => {
  function seedWork(blocks: number): string[] {
    const page = work.addPage("Engineering log");
    return Array.from({ length: blocks }, (_, i) => work.addBlock(page, `Note ${i}: deployed service ${i}`));
  }

  /** The section texts of seedWork's page holding these of its blocks. */
  function workSections(ids: string[], edits: Record<string, string> = {}): string[] {
    return sectionTexts(
      "Engineering log",
      ids.map((uuid) => ({ uuid, breadcrumb: [], text: edits[uuid] ?? work.blocks.get(uuid)!.text })),
    );
  }

  it("builds the index in bounded runs, then reports ready", async () => {
    const ids = seedWork(120);
    const chunks = workSections(ids);
    const first = await run();
    // The feed step embeds nothing; sections wait for the full listing.
    expect(first.graphs).toEqual([{ alias: "work", status: "building", pages: PAGES_PER_RUN, embedded: 0, deleted: 0, sections: 0, refused: 0 }]);
    expect(embedder.calls).toEqual([]);
    expect(work.feedRequests).toHaveLength(PAGES_PER_RUN);
    expect((await semanticStore().state(WORK_ID))?.status).toBe("building");

    await expireLeases();
    const second = await run();
    expect(second.graphs[0]).toMatchObject({ status: "ready", embedded: chunks.length, pages: 1, sections: 1 });
    expect(embedder.calls).toEqual([chunks]);
    expect(index.vectors.size).toBe(chunks.length);
    const state = await semanticStore().state(WORK_ID);
    expect(state).toMatchObject({ status: "ready", t: work.t, epoch: work.epoch, cursor: null, pendingT: null, error: null });
    for (const v of index.vectors.values()) expect(v.namespace).toBe(WORK_ID);
    await expectExactCounts();
    expect(await semanticStore().counts(WORK_ID)).toEqual({ graph: 120, total: 120 });
    expect(
      logged().some((l) => new RegExp(`^semantic index graph=work status=ready pages=1 embedded=${chunks.length} deleted=0 sections=1 refused=0 ms=\\d+$`).test(l)),
    ).toBe(true);
  });

  it("stays within the Free plan's 50 subrequests per run", async () => {
    seedWork(300);
    await graphs().add({
      alias: "home", graphId: HOME_ID, graphName: "Home", mode: "read", permission: "read", expiresAt: null, token: HOME_TOKEN,
    });
    home.addBlock(home.addPage("Home"), "Book the WOF");
    const d1 = vi.spyOn(env.DB, "prepare");
    const batch = vi.spyOn(env.DB, "batch");
    await run();
    // D1 round trips are prepare().run/first/all or one batch; count each batch once and each prepared statement outside one.
    const d1Calls = d1.mock.calls.length - batch.mock.calls.reduce((n, [stmts]) => n + stmts.length, 0) + batch.mock.calls.length;
    const syncCalls = work.feedRequests.length + home.feedRequests.length;
    const bindingCalls = embedder.calls.length + index.upserts + index.deletes + 1; // + describe
    expect(d1Calls + syncCalls + bindingCalls).toBeLessThanOrEqual(30);
    d1.mockRestore();
    batch.mockRestore();
  });

  it("re-embeds only sections whose text changed, and nothing when nothing did", async () => {
    const ids = seedWork(3);
    const [a, b] = ids;
    await runUntilReady();
    embedder.calls = [];
    const before = await rows();

    await run();
    await expireLeases();
    expect(embedder.calls).toEqual([]);
    expect(work.feedRequests.at(-1)?.searchParams.get("since")).toBe(String(work.t));

    work.edit(a, "Note 0: rolled back service 0");
    work.tagBlock(b, "ops");
    await run();
    expect(embedder.embeddedTexts).toEqual(workSections(ids, { [a]: "Note 0: rolled back service 0" }));
    const after = await rows();
    expect(after.find((r) => r.block_uuid === b)?.tags).toBe('["ops"]');
    expect(after.find((r) => r.block_uuid === b)?.hash).toBe(before.find((r) => r.block_uuid === b)?.hash);
    expect(after.find((r) => r.block_uuid === a)?.hash).not.toBe(before.find((r) => r.block_uuid === a)?.hash);
  });

  it("re-embeds a renamed page's section and a changed parent's", async () => {
    const page = work.addPage("Inbox");
    const parent = work.addBlock(page, "Groceries");
    const child = work.addBlock(page, "Milk", { parent });
    await runUntilReady();
    embedder.calls = [];
    work.renamePage(page, "Shopping");
    await run();
    expect(embedder.embeddedTexts).toEqual(["Shopping\n## Groceries\n- Milk"]);
    await expireLeases();
    embedder.calls = [];
    work.edit(parent, "Supermarket");
    await run();
    expect(embedder.embeddedTexts).toEqual(["Shopping\n## Supermarket\n- Milk"]);
    expect(child).toBeTruthy();
  });

  it("never embeds private blocks and drops blocks that become private", async () => {
    const secrets = work.addPage("Passwords", ["Private"]);
    work.addBlock(secrets, "bank pin 1234");
    const journal = work.addPage("Journal");
    const diary = work.addBlock(journal, "Therapy notes", { tags: ["PRIVATE"] });
    work.addBlock(journal, "Feeling better", { parent: diary });
    const plan = work.addBlock(journal, "Plan the offsite");
    const detail = work.addBlock(journal, "Book the venue", { parent: plan });
    await runUntilReady();
    expect(embedder.embeddedTexts).toEqual(["Journal\n## Plan the offsite\n- Book the venue"]);
    expect((await rows()).map((r) => r.block_uuid).sort()).toEqual([plan, detail].sort());

    work.tagBlock(plan, "private");
    await run();
    expect(await rows()).toEqual([]);
    expect(index.vectors.size).toBe(0);
  });

  it("deletes removed blocks, and stale rows found by a full listing after a reset", async () => {
    const [a, b, c] = seedWork(3);
    await runUntilReady();
    work.remove(a);
    await run();
    expect((await rows()).map((r) => r.block_uuid)).toEqual([b, c]);
    expect(index.vectors.size).toBe(1); // the page's one section, rebuilt without a

    await expireLeases();
    work.remove(b, { silently: true }); // gone in a re-uploaded snapshot: no change recorded
    work.reset();
    embedder.calls = [];
    await run();
    expect(work.feedRequests.at(-2)?.searchParams.get("since")).not.toBeNull(); // answered 410
    expect(work.feedRequests.at(-1)?.searchParams.get("since")).toBeNull(); // full listing
    expect((await rows()).map((r) => r.block_uuid)).toEqual([c]);
    expect(index.vectors.size).toBe(1);
    expect(embedder.embeddedTexts).toEqual(workSections([c])); // b left the page's one section
    await expectExactCounts();
    expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", epoch: "epoch-2", t: work.t });
  });

  it("sweeps stale rows across the pages of a full listing", async () => {
    const ids = seedWork(130);
    await runUntilReady();
    const gone = [ids[10], ids[75], ids[129]];
    for (const id of gone) work.remove(id, { silently: true });
    work.reset();
    await runUntilReady();
    expect((await rows()).map((r) => r.block_uuid)).toEqual(ids.filter((id) => !gone.includes(id)));
    expect(index.vectors.size).toBe(workSections(ids.filter((id) => !gone.includes(id))).length);
    await expectExactCounts();
    expect((await semanticStore().counts(WORK_ID)).graph).toBe(127);
  });

  it("stops at the vector cap and says so", async () => {
    const ids = seedWork(60);
    const chunks = workSections(ids).length;
    expect(chunks).toBeGreaterThan(1);
    await run(1);
    const state = await semanticStore().state(WORK_ID);
    expect(state?.status).toBe("full");
    expect(state?.error).toBe(
      `index is full: 0 of 1 vectors stored and this page adds ${chunks}; raise connector.semanticSearch.maxVectors (README 11.11)`,
    );
    expect(index.vectors.size).toBe(0);
    await expireLeases();
    await run(1000);
    expect(index.vectors.size).toBe(chunks);
    expect((await semanticStore().state(WORK_ID))?.status).toBe("ready");
    await expectExactCounts();
  });

  it("checks the cap against every graph's vectors without counting them", async () => {
    seedWork(30);
    const page = home.addPage("Garden");
    for (let i = 0; i < 30; i++) home.addBlock(page, `Plant ${i}`);
    await graphs().add({
      alias: "home", graphId: HOME_ID, graphName: "Home", mode: "write", permission: "both", expiresAt: null, token: HOME_TOKEN,
    });
    await run(1);
    // Each graph's page is one section; whichever graph runs second finds the first one's in the total.
    const states = await semanticStore().states();
    expect(states.map((s) => s.status).sort()).toEqual(["full", "ready"]);
    expect(states.find((s) => s.status === "full")?.error).toMatch(/^index is full: 1 of 1 vectors stored and this page adds 1;/);
    await expectExactCounts();
  });

  it("refuses a block row for a graph with no state row", async () => {
    await expect(
      env.DB.prepare(
        "INSERT INTO semantic_blocks (vector_id, graph_id, block_uuid, page_uuid, page_title, breadcrumb, text, tags, hash) VALUES ('v', 'g', 'b', 'p', 'P', '[]', 't', '[]', 'h')",
      ).run(),
    ).rejects.toThrow(/semantic_blocks row without a semantic_state row/);
  });

  it("records token, encryption and model failures on the graph and recovers", async () => {
    seedWork(3);
    work.failStatus = 401;
    await run();
    let state = await semanticStore().state(WORK_ID);
    expect(state).toMatchObject({ status: "error" });
    expect(state?.error).toBe("token for graph 'work' expired or lacks permission — reconnect it at https://mcp.example.com/graphs");

    await expireLeases();
    work.failStatus = null;
    embedder.failWith = new Error("3036: daily neuron allocation exhausted");
    await run();
    state = await semanticStore().state(WORK_ID);
    expect(state?.status).toBe("error");
    expect(state?.error).toBe("Workers AI embedding failed: 3036: daily neuron allocation exhausted");
    expect(state?.cursor).toBeNull();
    expect(index.vectors.size).toBe(0);

    await expireLeases();
    embedder.failWith = null;
    await run();
    expect((await semanticStore().state(WORK_ID))?.status).toBe("ready");

    await expireLeases();
    work.e2ee = true;
    await run();
    expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "skipped-e2ee" });
  });

  it("stops for the run on a rate limit without changing the state", async () => {
    seedWork(3);
    work.failStatus = 429;
    const report = await run();
    expect(report.graphs[0].status).toBe("rate-limited");
    expect((await semanticStore().state(WORK_ID))?.status).toBe("building");
  });

  describe("a sync request the server never answers (issue 53)", () => {
    /**
     * The real fake sync server, except that `env.SYNC.fetch` itself rejects (the Durable Object was
     * stopped or reset mid-request) for each request `rejectWith` returns a value for.
     */
    function rejectingEnv(rejectWith: (request: Request, nth: number) => unknown): Env {
      const inner = fakeSync([work, home]);
      const counts = new Map<string, number>();
      const SYNC = {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init);
          const auth = request.headers.get("Authorization") ?? "";
          const nth = (counts.get(auth) ?? 0) + 1;
          counts.set(auth, nth);
          const reason = rejectWith(request, nth);
          if (reason !== undefined) throw reason;
          return inner.fetch(request);
        },
      } as unknown as Fetcher;
      return testEnv({ SYNC });
    }

    const reset = new Error("The Durable Object was reset");
    const bearer = (token: string) => (r: Request) => (r.headers.get("Authorization") === `Bearer ${token}` ? reset : undefined);

    async function connectHome(): Promise<void> {
      await graphs().add({
        alias: "home", graphId: HOME_ID, graphName: "Home", mode: "read", permission: "read", expiresAt: null, token: HOME_TOKEN,
      });
      home.addBlock(home.addPage("Home"), "Book the WOF");
    }

    it("records the failure on the first graph visited and still indexes the next graph", async () => {
      seedWork(3);
      await connectHome(); // 'home' sorts first, so it is visited first
      const report = await run(undefined, rejectingEnv(bearer(HOME_TOKEN)));
      expect(report.graphs.map((g) => [g.alias, g.status])).toEqual([["home", "error"], ["work", "ready"]]);
      expect(await semanticStore().state(HOME_ID)).toMatchObject({
        status: "error",
        error: "the sync server gave no answer: The Durable Object was reset",
      });
      expect(work.feedRequests.length).toBeGreaterThan(0);
      expect(logged()).toContainEqual(expect.stringMatching(/^semantic index graph=home status=error pages=1 /));

      await expireLeases();
      await run();
      expect(await semanticStore().state(HOME_ID)).toMatchObject({ status: "ready", error: null });
    });

    it("records the failure on a later graph instead of leaving it leased as building", async () => {
      seedWork(3);
      await connectHome();
      const report = await run(undefined, rejectingEnv(bearer(WORK_TOKEN)));
      expect(report.graphs.map((g) => [g.alias, g.status])).toEqual([["home", "ready"], ["work", "error"]]);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({
        status: "error",
        error: "the sync server gave no answer: The Durable Object was reset",
      });
    });

    it("keeps the pages already committed when a later page of the same graph is not answered, and resumes", async () => {
      seedWork(120);
      const report = await run(undefined, rejectingEnv((r, nth) => (nth === 2 ? reset : undefined)));
      expect(report.graphs).toEqual([{ alias: "work", status: "error", pages: 2, embedded: 0, deleted: 0, sections: 0, refused: 0 }]);
      const state = await semanticStore().state(WORK_ID);
      expect(state).toMatchObject({ status: "error", error: "the sync server gave no answer: The Durable Object was reset" });
      expect(state?.cursor).not.toBeNull(); // page 1's cursor was committed and is kept
      expect((await rows()).length).toBe(PAGE_SIZE);
      expect(index.vectors.size).toBe(0);

      await expireLeases();
      await runUntilReady();
      expect((await rows()).length).toBe(120);
      expect(index.vectors.size).toBe((await env.DB.prepare("SELECT count(*) AS n FROM semantic_sections").first<{ n: number }>())?.n);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", error: null });
    });

    it("treats a rejection that is not an Error (a bare string) the same way", async () => {
      seedWork(3);
      const report = await run(undefined, rejectingEnv(() => "connection lost"));
      expect(report.graphs[0].status).toBe("error");
      expect((await semanticStore().state(WORK_ID))?.error).toBe("the sync server gave no answer: connection lost");
    });

    it("costs no more D1 statements than a sync server error does", async () => {
      seedWork(3);
      await connectHome();
      const statements = async (e: Env): Promise<number> => {
        await env.DB.exec("DELETE FROM semantic_state;");
        const d1 = vi.spyOn(env.DB, "prepare");
        try {
          await run(undefined, e);
          return d1.mock.calls.length;
        } finally {
          d1.mockRestore();
        }
      };
      work.failStatus = 500;
      home.failStatus = 500;
      const httpError = await statements(testEnv());
      work.failStatus = null;
      home.failStatus = null;
      const rejected = await statements(rejectingEnv(() => reset));
      expect(rejected).toBe(httpError);
    });
  });

  it("refuses an index with the wrong dimensions", async () => {
    seedWork(3);
    index.dimensions = 768;
    await expect(run()).rejects.toThrow("the Vectorize index has 768 dimensions; semantic search needs 384");
  });

  it("leaves a graph alone while another run holds its lease", async () => {
    seedWork(3);
    const held = await semanticStore().lease(WORK_ID, Date.now(), Date.now() + 50_000);
    expect(held?.status).toBe("building");
    const report = await run();
    expect(report.graphs[0].status).toBe("leased");
    expect(work.feedRequests).toHaveLength(0);
  });

  it("deletes a disconnected graph's vectors and state", async () => {
    seedWork(3);
    await runUntilReady();
    await graphs().remove("work");
    const report = await run();
    expect(report.orphansDeleted).toBe(1); // the page's one section
    expect(index.vectors.size).toBe(0);
    expect(await rows()).toEqual([]);
    await expectExactCounts();
    await run();
    expect(await semanticStore().state(WORK_ID)).toBeNull();
  });

  it("runs from the Worker's cron only when semantic search is configured", async () => {
    seedWork(3);
    const connector = createConnector({ githubFetch: async () => new Response(null, { status: 599 }) });
    const controller = { cron: "* * * * *", scheduledTime: Date.now(), noRetry() {} } as ScheduledController;
    await expect(connector.scheduled!(controller, testEnv(), createExecutionContext())).rejects.toThrow(
      /semantic search is not configured/,
    );
    await connector.scheduled!(controller, semanticEnv(), createExecutionContext());
    expect(index.vectors.size).toBe(1); // the page's one section
  });
});

type Handler = (request: Request, env: unknown, ctx: ExecutionContext) => Promise<Response>;

async function rpc(e: Env, method: string, params: unknown): Promise<any> {
  const handler: Handler = (request, _env, ctx) => mcpHandler(e, ctx)(request, e, ctx);
  const request = new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const ctx = createExecutionContext();
  const res = await handler(request, e, ctx);
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  const json = res.headers.get("Content-Type")?.includes("text/event-stream")
    ? text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6))).find((m) => m.id === 1)
    : JSON.parse(text);
  expect(json.error).toBeUndefined();
  return json.result;
}

async function callTool(e: Env, name: string, args: Record<string, unknown>) {
  const result = await rpc(e, "tools/call", { name, arguments: args });
  return { isError: result.isError === true, text: result.content.map((c: { text: string }) => c.text).join("\n") };
}

/**
 * semantic_index_status's text for seedTwo on the fakes, captured before the stage 2 refactor. `vectors`
 * is Vectorize's own count: 1 since the index stores sections, seedTwo's two blocks being one
 * (plan 2026-12-18 stage 3; it was 2 under per-block vectors). Stage 4 added indexed-sections,
 * pending-pages, refused-pages and index.stored-vectors; every earlier key keeps its value and order.
 */
const SEMANTIC_INDEX_STATUS_PIN = {
  notStarted: `{
  "graph": "work",
  "status": "not started",
  "indexed-blocks": 0,
  "indexed-sections": 0,
  "pending-pages": 0,
  "refused-pages": 0,
  "listing-in-progress": null,
  "indexed-at": null,
  "error": null,
  "index": {
    "model": "@cf/baai/bge-small-en-v1.5",
    "dimensions": 384,
    "expected-dimensions": 384,
    "vectors": 0,
    "stored-blocks": 0,
    "stored-vectors": 0,
    "max-vectors": 5000,
    "daily-section-blocks": 4000
  }
}`,
  ready: `{
  "graph": "work",
  "status": "ready",
  "indexed-blocks": 2,
  "indexed-sections": 1,
  "pending-pages": 0,
  "refused-pages": 0,
  "listing-in-progress": null,
  "indexed-at": "<indexed-at>",
  "error": null,
  "index": {
    "model": "@cf/baai/bge-small-en-v1.5",
    "dimensions": 384,
    "expected-dimensions": 384,
    "vectors": 1,
    "stored-blocks": 2,
    "stored-vectors": 1,
    "max-vectors": 5000,
    "daily-section-blocks": 4000
  }
}`,
};

describe("tools", () => {
  it("are listed only when semantic search is configured, with help to match", async () => {
    const off = (await rpc(testEnv(), "tools/list", {})).tools.map((t: { name: string }) => t.name).sort();
    expect(off).toEqual(committedManifest.map((e) => e.name).filter((n) => !SEMANTIC_TOOLS.includes(n)));
    const onTools = (await rpc(semanticEnv(), "tools/list", {})).tools;
    expect(onTools.map((t: { name: string }) => t.name).sort()).toEqual(committedManifest.map((e) => e.name));
    for (const name of SEMANTIC_TOOLS) {
      const tool = onTools.find((t: { name: string }) => t.name === name);
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      expect(tool.inputSchema.required).toContain("graph");
    }
    expect((await callTool(testEnv(), "connector_help", {})).text).not.toContain("semantic_search");
    expect((await callTool(semanticEnv(), "connector_help", {})).text).toContain("semantic_search");
  });

  it("semantic_search merges meaning and title matches and says which found each", async () => {
    const page = work.addPage("Car");
    const wof = work.addBlock(page, "Book the WOF before March");
    const tyres = work.addBlock(page, "Rotate the tyres at the mechanic");
    const other = work.addBlock(work.addPage("Recipes"), "Car-free Sunday lunch");
    await runUntilReady();

    const result = await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "car", limit: 5 });
    expect(result.isError).toBe(false);
    const body = JSON.parse(result.text);
    expect(body.index).toEqual({ status: "ready", blocks: 3 });
    const byUuid = new Map(body.results.map((r: { uuid: string }) => [r.uuid, r]));
    expect(byUuid.get(page)).toMatchObject({ resource: "pages", text: "Car", "found-by": ["keyword"] });
    expect(byUuid.get(other)).toMatchObject({ page: "Recipes", text: "Car-free Sunday lunch" });
    expect((byUuid.get(other) as { "found-by": string[] })["found-by"]).toContain("keyword");
    // The WOF and tyres blocks are one section (the Car page's); search re-ranks its members, so each
    // is a hit of its own, found by meaning.
    expect(byUuid.get(tyres)).toMatchObject({ page: "Car", breadcrumb: [], text: "Rotate the tyres at the mechanic" });
    expect((byUuid.get(tyres) as { "found-by": string[] })["found-by"]).toContain("semantic");
    expect(byUuid.get(wof)).toMatchObject({ page: "Car", breadcrumb: [], text: "Book the WOF before March" });
    expect((byUuid.get(wof) as { "found-by": string[] })["found-by"]).toContain("semantic");
    for (let i = 1; i < body.results.length; i++) expect(body.results[i - 1].score).toBeGreaterThanOrEqual(body.results[i].score);
    expect(home.searchRequests).toHaveLength(0);
    expect(work.searchRequests[0].searchParams.get("types")).toBe("blocks,pages");
    expect(logged().at(-1)).toMatch(/^tool semantic_search graph=work status=ok ms=\d+$/);
  });

  it("semantic_search filters by tag on both sides and limits results", async () => {
    const page = work.addPage("Trips", ["travel-plans"]);
    work.addBlock(page, "Flights to Queenstown booked");
    work.addBlock(work.addPage("Work"), "Queenstown offsite budget");
    await runUntilReady();
    const body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "Queenstown", tag: "Travel-Plans" })).text);
    expect(body.results.map((r: { text: string }) => r.text)).toEqual(["Flights to Queenstown booked"]);
    const one = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "Queenstown", limit: 1 })).text);
    expect(one.results).toHaveLength(1);
  });

  it("semantic_search drops a vector whose row was just deleted", async () => {
    const a = work.addBlock(work.addPage("P"), "Quarterly budget review");
    await runUntilReady();
    await env.DB.exec("DELETE FROM semantic_blocks");
    const body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "money" })).text);
    expect(body.results).toEqual([]);
    expect(index.vectors.size).toBe(1);
    expect(a).toBeTruthy();
  });

  // Memory mode and updated_after make a signals request; a vector whose row is gone must not reach its ids.
  it.each([
    ["rank memory", { rank: "memory" }],
    ["updated_after", { updated_after: "2020-01-01" }],
  ])("semantic_search with %s sends no stale vector id to the signals view after a row is deleted", async (_label, extra) => {
    work.addBlock(work.addPage("P"), "Quarterly budget review");
    await runUntilReady();
    await env.DB.exec("DELETE FROM semantic_blocks");
    work.signalsRequests = [];
    const result = await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "money", ...extra });
    expect(result).toEqual({ isError: false, text: expect.stringContaining("\"results\"") });
    expect(JSON.parse(result.text).results).toEqual([]);
    expect(index.vectors.size).toBe(1);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    for (const url of work.signalsRequests) for (const id of url.searchParams.get("ids")!.split(",")) expect(id).toMatch(uuid);
  });

  it("semantic_search refuses an unknown graph and reports model failures as tool errors", async () => {
    const unknown = await callTool(semanticEnv(), "semantic_search", { graph: "nope", q: "x" });
    expect(unknown).toEqual({ isError: true, text: "unknown graph 'nope' — call list_graphs for the connected aliases" });
    embedder.failWith = new Error("model down");
    const failed = await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "x" });
    expect(failed).toEqual({ isError: true, text: "semantic query failed: model down" });
  });

  it("semantic_index_status reports the graph and the index", async () => {
    seedTwo();
    await runUntilReady();
    const status = JSON.parse((await callTool(semanticEnv("5000"), "semantic_index_status", { graph: "work" })).text);
    expect(status).toMatchObject({
      graph: "work",
      status: "ready",
      "indexed-blocks": 2,
      "listing-in-progress": null,
      error: null,
      index: { model: "@cf/baai/bge-small-en-v1.5", dimensions: 384, "expected-dimensions": 384, vectors: 1, "stored-blocks": 2, "max-vectors": 5000, "daily-section-blocks": 4000 },
    });
    expect(typeof status["indexed-at"]).toBe("string");
  });

  // Plan 2026-11-22 stage 2 step 1: captured on the tree before semanticStatusPart moved into
  // src/semantic/status.ts. The text must stay byte-identical (key order and indentation too); only
  // indexed-at, a clock reading, is replaced before comparing.
  it("semantic_index_status output is unchanged (pin captured before the status refactor)", async () => {
    seedTwo();
    // Before any run there is no state row: every field takes its fallback.
    const before = await callTool(semanticEnv("5000"), "semantic_index_status", { graph: "work" });
    expect(before).toEqual({ isError: false, text: SEMANTIC_INDEX_STATUS_PIN.notStarted });
    await runUntilReady();
    const result = await callTool(semanticEnv("5000"), "semantic_index_status", { graph: "work" });
    expect(result.isError).toBe(false);
    const indexedAt = JSON.parse(result.text)["indexed-at"];
    expect(indexedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
    expect(result.text.replace(indexedAt, "<indexed-at>")).toBe(SEMANTIC_INDEX_STATUS_PIN.ready);
  });

  function seedTwo() {
    const page = work.addPage("P");
    work.addBlock(page, "one");
    work.addBlock(page, "two");
  }
});

describe("similarity and ranks", () => {
  // Crafted vectors: the query is axis 0, so a block's cosine is exactly the value given to `block`.
  // A block given null is orthogonal to the query and never comes back by meaning.
  const Q = "northwind";
  let crafted: CraftedEmbedder;

  beforeEach(() => {
    crafted = new CraftedEmbedder();
    embedder = crafted;
    crafted.vectors.set(Q, axis(0));
  });

  function block(pageTitle: string, pageId: string, text: string, cos: number | null): string {
    return craftedBlock(crafted, pageTitle, pageId, text, cos);
  }

  interface Body {
    results: { uuid: string; text: string; similarity: number | null; "semantic-rank": number | null; "keyword-rank": number | null; "found-by": string[] }[];
    index: unknown;
    "below-min-similarity"?: number;
  }

  async function search(args: Record<string, unknown> = {}): Promise<Body> {
    const result = await callTool(semanticEnv(), "semantic_search", { graph: "work", q: Q, limit: 50, ...args });
    expect(result.isError, result.text).toBe(false);
    return JSON.parse(result.text);
  }

  function hit(body: Body, uuid: string) {
    const found = body.results.find((r) => r.uuid === uuid);
    expect(found, uuid).toBeDefined();
    return found!;
  }

  it("similarity is the index's cosine at 3 dp, with the semantic rank", async () => {
    const stock = work.addPage("Stock");
    const top = block("Stock", stock, "Pallet count for aisle four", 0.8125);
    const second = block("Stock", stock, "Forklift service due", 0.5);
    await runUntilReady();
    const body = await search();
    expect(hit(body, top)).toMatchObject({ similarity: 0.813, "semantic-rank": 1, "found-by": ["semantic"] });
    expect(hit(body, second)).toMatchObject({ similarity: 0.5, "semantic-rank": 2 });
  });

  it("keyword-rank is null for a semantic-only hit; similarity and semantic-rank are null for a keyword-only hit", async () => {
    const page = work.addPage("Northwind warehouse");
    const meaning = block("Stock", work.addPage("Stock"), "Pallet count for aisle four", 0.7);
    await runUntilReady();
    const body = await search();
    expect(hit(body, page)).toMatchObject({ similarity: null, "semantic-rank": null, "keyword-rank": 1, "found-by": ["keyword"] });
    expect(hit(body, meaning)).toMatchObject({ similarity: 0.7, "semantic-rank": 1, "keyword-rank": null, "found-by": ["semantic"] });
  });

  it("an indexed keyword hit outside the semantic top 50 has null similarity, from one Vectorize query and no embedding of its block", async () => {
    const filler = work.addPage("Filler");
    for (let i = 0; i < 51; i++) block("Filler", filler, `filler line ${i}`, 0.9);
    const target = block("Accounts", work.addPage("Accounts"), "Northwind invoice", 0.1);
    await runUntilReady();
    expect((await rows()).map((r) => r.block_uuid)).toContain(target);
    index.queries = 0;
    crafted.calls = [];
    work.searchRequests = [];
    const body = await search();
    expect(hit(body, target)).toMatchObject({ similarity: null, "semantic-rank": null, "keyword-rank": 1, "found-by": ["keyword"] });
    expect(index.queries).toBe(1);
    // The query, then the 50 nearest sections' blocks (re-ranked); the target's block is not among them.
    expect(crafted.calls.map((c) => c.length)).toEqual([1, 50]);
    expect(crafted.calls[0]).toEqual([Q]);
    expect(crafted.calls[1]).not.toContain("Accounts > Northwind invoice");
    expect(work.searchRequests).toHaveLength(1);
  });

  it("ranks are after the tag filter", async () => {
    const trips = work.addPage("Trips", ["travel"]);
    block("Office", work.addPage("Office"), "Office hours", 0.9);
    const ferry = block("Trips", trips, "Ferry times", 0.8);
    await runUntilReady();
    const body = await search({ tag: "travel" });
    expect(body.results.map((r) => r.uuid)).toEqual([ferry]);
    expect(hit(body, ferry)).toMatchObject({ similarity: 0.8, "semantic-rank": 1 });
  });

  it("min_similarity drops below the value on the raw cosine, keeps one at it and keeps keyword-only hits", async () => {
    const stock = work.addPage("Stock");
    const kept = block("Stock", stock, "Pallet count for aisle four", 0.6);
    const dropped = block("Stock", stock, "Forklift service due", 0.5996);
    const decoy = block("Stock", stock, "Northwind decoy", null);
    await runUntilReady();

    const without = await search();
    expect(without).not.toHaveProperty("below-min-similarity");
    expect(hit(without, dropped)).toMatchObject({ similarity: 0.6, "semantic-rank": 2 });

    const body = await search({ min_similarity: 0.6 });
    expect(body["below-min-similarity"]).toBe(1);
    expect(body.results.map((r) => r.uuid).sort()).toEqual([kept, decoy].sort());
    expect(hit(body, kept)).toMatchObject({ similarity: 0.6, "semantic-rank": 1 });
    expect(hit(body, decoy)).toMatchObject({ similarity: null, "semantic-rank": null, "keyword-rank": 1 });
  });

  it("min_similarity 0 drops nothing and reports 0; tag-filtered and deleted rows are not counted", async () => {
    const trips = work.addPage("Trips", ["travel"]);
    const a = block("Trips", trips, "Ferry times", 0.3);
    const c = block("Trips", trips, "Hostel booking", 0.1);
    block("Office", work.addPage("Office"), "Office hours", 0.2);
    const gone = block("Gone", work.addPage("Gone"), "Old note", 0.05);
    await runUntilReady();
    await env.DB.prepare("DELETE FROM semantic_blocks WHERE block_uuid = ?").bind(gone).run();

    const zero = await search({ tag: "travel", min_similarity: 0 });
    expect(zero["below-min-similarity"]).toBe(0);
    expect(zero.results.map((r) => r.uuid)).toEqual([a, c]);

    const tagged = await search({ tag: "travel", min_similarity: 0.25 });
    expect(tagged.results.map((r) => r.uuid)).toEqual([a]);
    expect(tagged["below-min-similarity"]).toBe(1);

    const untagged = await search({ min_similarity: 0.25 });
    expect(untagged.results.map((r) => r.uuid)).toEqual([a]);
    expect(untagged["below-min-similarity"]).toBe(2);
  });

  it("zod refuses min_similarity outside 0 to 1, and the schema says so", async () => {
    block("Stock", work.addPage("Stock"), "Pallet count", 0.7);
    await runUntilReady();
    for (const value of [-0.1, 1.1]) {
      const result = await callTool(semanticEnv(), "semantic_search", { graph: "work", q: Q, min_similarity: value });
      expect(result.isError, String(value)).toBe(true);
      expect(result.text, String(value)).toContain("min_similarity");
    }
    expect((await search({ min_similarity: 1 }))["below-min-similarity"]).toBe(1);
    const tool = (await rpc(semanticEnv(), "tools/list", {})).tools.find((t: { name: string }) => t.name === "semantic_search");
    expect(tool.inputSchema.properties.min_similarity).toMatchObject({ type: "number", minimum: 0, maximum: 1 });
    expect(tool.inputSchema.required).not.toContain("min_similarity");
  });

  describe("short blocks (design 2026-11-07 section 3.2)", () => {
    // Three content words, none of them in any block's or page's title, so the keyword leg's term
    // searches return nothing and the semantic order alone decides the results.
    const MULTI = "inventory level reporting";
    const order = (body: Body) => body.results.map((r) => r.uuid);

    function query(q: string): string {
      crafted.vectors.set(q, axis(0));
      return q;
    }

    it("a 2-word block at 0.58 drops below a 3-word block at 0.46 for a 3-content-word query, past a 0.50 decoy", async () => {
      const page = work.addPage("Warehouse");
      const short = block("Warehouse", page, "Stock dashboards", 0.58);
      const decoy = block("Warehouse", page, "Forklift service due Friday", 0.5);
      const target = block("Warehouse", page, "Stock on hand", 0.46);
      await runUntilReady();
      expect(contentWords(MULTI)).toHaveLength(3);
      // 0.58 x 0.75 = 0.435 < 0.46, while 0.58 x 0.85 = 0.493 would stay above it: the weight is pinned.
      const body = await search({ q: query(MULTI) });
      expect(order(body)).toEqual([decoy, target, short]);
      expect(body.results.every((r) => r["keyword-rank"] === null)).toBe(true);
      // Ordering only: the demoted block reports its raw cosine and its rank after the rule.
      expect(hit(body, short)).toMatchObject({ similarity: 0.58, "semantic-rank": 3 });
      expect(hit(body, target)).toMatchObject({ similarity: 0.46, "semantic-rank": 2 });
      // The floor compares the raw value: 0.58 passes 0.5 although its ordering value is 0.435.
      const floored = await search({ q: query(MULTI), min_similarity: 0.5 });
      expect(order(floored)).toEqual([decoy, short]);
      expect(floored["below-min-similarity"]).toBe(1);
      expect(hit(floored, short)).toMatchObject({ similarity: 0.58, "semantic-rank": 2 });
    });

    it("demotes 1-word and whitespace-padded 2-word blocks, and any query of 3 or more content words", async () => {
      const page = work.addPage("Warehouse");
      const one = block("Warehouse", page, "Dashboards", 0.58);
      const padded = block("Warehouse", page, "  Stock \t  dashboards ", 0.57);
      const target = block("Warehouse", page, "Stock on hand", 0.46);
      await runUntilReady();
      for (const q of [MULTI, "weekly inventory level reporting", "what is the inventory level reporting?"]) {
        expect(contentWords(q).length, q).toBeGreaterThanOrEqual(3);
        expect(order(await search({ q: query(q) })), q).toEqual([target, one, padded]);
      }
    });

    it("a 1-word label with a child is weighed by its own words, so it drops below the child that answers (members are scored by their own similarity)", async () => {
      const page = work.addPage("Warehouse");
      const label = work.addBlock(page, "Dashboards");
      const child = work.addBlock(page, "Stock on hand", { parent: label });
      const [section] = sectionTexts("Warehouse", [
        { uuid: label, breadcrumb: [], text: "Dashboards" },
        { uuid: child, breadcrumb: ["Dashboards"], text: "Stock on hand" },
      ]);
      crafted.vectors.set(section, unitAt(0.6));
      crafted.vectors.set(documentText({ pageTitle: "Warehouse", breadcrumb: [], text: "Dashboards" }), unitAt(0.58));
      crafted.vectors.set(documentText({ pageTitle: "Warehouse", breadcrumb: ["Dashboards"], text: "Stock on hand" }), unitAt(0.46));
      const decoy = block("Other", work.addPage("Other"), "Forklift service due Friday", 0.5);
      await runUntilReady();
      const body = await search({ q: query(MULTI) });
      // 0.58 x 0.75 = 0.435: below the decoy's 0.5 and the child's 0.46, though its section has five words.
      expect(order(body)).toEqual([decoy, child, label]);
      expect(hit(body, label)).toMatchObject({ similarity: 0.58, "semantic-rank": 3 });
    });

    it("a hit that stands for its section (past the member re-rank, at the section's similarity) is weighed by the section's words", async () => {
      const page = work.addPage("Warehouse");
      const label = work.addBlock(page, "Dashboards");
      // More members than one search re-ranks, so the section is one hit: the shallowest member, its label.
      const children = Array.from({ length: MEMBER_EMBEDS_PER_SEARCH + 1 }, (_, i) =>
        work.addBlock(page, `zz note ${i}`, { parent: label }),
      );
      const rows = [
        { uuid: label, breadcrumb: [], text: "Dashboards" },
        ...children.map((uuid, i) => ({ uuid, breadcrumb: ["Dashboards"], text: `zz note ${i}` })),
      ];
      const sections = sectionTexts("Warehouse", rows);
      expect(sections).toHaveLength(1);
      crafted.vectors.set(sections[0], unitAt(0.58));
      const decoy = block("Other", work.addPage("Other"), "Forklift service due Friday", 0.5);
      await runUntilReady();
      const body = await search({ q: query(MULTI) });
      expect(order(body)).toEqual([label, decoy]);
      expect(hit(body, label)).toMatchObject({ similarity: 0.58, "section-blocks": children.length + 1 });
    });

    it("does not demote for a query of 2 content words, stopwords and short words aside", async () => {
      const page = work.addPage("Warehouse");
      const short = block("Warehouse", page, "Stock dashboards", 0.58);
      const decoy = block("Warehouse", page, "Forklift service due Friday", 0.5);
      const target = block("Warehouse", page, "Stock on hand", 0.46);
      await runUntilReady();
      for (const q of ["stock reporting", "is it the stock reporting of us?", "reporting"]) {
        expect(contentWords(q).length, q).toBeLessThan(3);
        expect(order(await search({ q: query(q) })), q).toEqual([short, decoy, target]);
      }
    });

    it("does not demote a 3-word block, whose text alone is counted (not the page title)", async () => {
      const page = work.addPage("Warehouse");
      const three = block("Warehouse", page, "Stock on hand", 0.58);
      const decoy = block("Warehouse", page, "Forklift service due Friday", 0.5);
      const four = block("Warehouse", page, "Pallets in aisle four", 0.46);
      // A 2-word block alone under a long page title: its section's text is long, its own text is not.
      const other = work.addPage("Northwind warehouse stock on hand counts");
      const short = block("Northwind warehouse stock on hand counts", other, "Reorder now", 0.55);
      await runUntilReady();
      expect(order(await search({ q: query(MULTI) }))).toEqual([three, decoy, four, short]);
    });

    it("ties after demotion keep vector order", async () => {
      const page = work.addPage("Warehouse");
      // 0.5 x 0.75 = 0.375 exactly, equal to the 3-word block's raw 0.375; vector order puts the short block first.
      const long = block("Warehouse", page, "Stock on hand", 0.375);
      const short = block("Warehouse", page, "Stock dashboards", 0.5);
      await runUntilReady();
      expect(order(await search({ q: query(MULTI) }))).toEqual([short, long]);
    });

    it("adds no D1 statement: the demoting search prepares the same statements as one that does not demote", async () => {
      const page = work.addPage("Warehouse");
      block("Warehouse", page, "Stock dashboards", 0.58);
      block("Warehouse", page, "Stock on hand", 0.46);
      await runUntilReady();
      const statements: string[] = [];
      const db = new Proxy(env.DB, {
        get(target, prop) {
          if (prop === "prepare") return (sql: string) => (statements.push(sql), target.prepare(sql));
          const value = Reflect.get(target, prop);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const run = async (q: string) => {
        statements.length = 0;
        const result = await callTool({ ...semanticEnv(), DB: db } as Env, "semantic_search", { graph: "work", q: query(q) });
        expect(result.isError, result.text).toBe(false);
        return [...statements];
      };
      const demoting = await run(MULTI);
      const plain = await run("stock reporting");
      expect(demoting).toEqual(plain);
      expect(demoting.filter((sql) => sql.includes("semantic_"))).toHaveLength(3);
    });
  });
});

describe("keyword leg (design 2026-11-07 section 3.3)", () => {
  interface Hit {
    uuid: string;
    text: string;
    "keyword-rank": number | null;
    "found-by": string[];
  }

  async function search(q: string, args: Record<string, unknown> = {}, e: Env = semanticEnv()): Promise<Hit[]> {
    const result = await callTool(e, "semantic_search", { graph: "work", q, limit: 50, ...args });
    expect(result.isError, result.text).toBe(false);
    return JSON.parse(result.text).results;
  }

  /** Each keyword hit's uuid in keyword-rank order. */
  function keywordOrder(hits: Hit[]): string[] {
    return hits
      .filter((h) => h["keyword-rank"] !== null)
      .sort((a, b) => a["keyword-rank"]! - b["keyword-rank"]!)
      .map((h) => h.uuid);
  }

  const requested = () => work.searchRequests.map((u) => [u.searchParams.get("q"), u.searchParams.get("limit"), u.searchParams.get("types")]);

  // "reporting dashboard stock": the terms are reporting, dashboard, stock (9, 9, 5 characters).
  const Q3 = "reporting dashboard stock";

  it("a uuid matched by 2 terms at rank 3 is kept; uuids matched by 1 term are left out, even at rank 1", async () => {
    const misc = work.addPage("Misc");
    // searchGraph orders a term's blocks alphabetically, so the prefixes set each rank.
    const one = work.addBlock(misc, "aa reporting one"); // reporting rank 1
    const decoy = work.addBlock(misc, "bb reporting decoy"); // reporting rank 2, before x in first appearance
    const two = work.addBlock(misc, "cc reporting dashboard two"); // reporting rank 3, dashboard rank 3
    const x = work.addBlock(misc, "ab dashboard x"); // dashboard rank 1
    const y = work.addBlock(misc, "ac dashboard y"); // dashboard rank 2
    await runUntilReady();
    expect(distinctiveTerms(Q3)).toEqual(["reporting", "dashboard", "stock"]);
    // "stock" matches nothing; an empty term list is not a failure.
    const hits = await search(Q3);
    expect(keywordOrder(hits)).toEqual([two]);
    for (const single of [one, decoy, x, y]) expect(hits.find((h) => h.uuid === single)?.["keyword-rank"] ?? null).toBeNull();
  });

  it("a one-term title match does not outrank the best meaning match (the WOF question with decoy titles)", async () => {
    const car = work.addPage("Car");
    const wof = work.addBlock(car, "WOF due on 14 March, book it at the garage");
    for (const title of ["Car insurance", "Carpooling", "Fitness plan"]) work.addBlock(work.addPage(title), `Notes for ${title.toLowerCase()} later`);
    await runUntilReady();
    const q = "When is the car's warrant of fitness due?";
    const hits = await search(q);
    expect(keywordOrder(hits)).toEqual([]);
    expect(hits[0].uuid).toBe(wof);
    // A phrase match is still a keyword hit when only one term matches it.
    const phrase = work.addBlock(car, "is the car's warrant of fitness due? ask the garage");
    await runUntilReady();
    expect(keywordOrder(await search(q))).toEqual([phrase]);
  });

  it("three lists beat two at any rank; a uuid repeated in one list counts once", async () => {
    const misc = work.addPage("Misc");
    const three = work.addBlock(misc, "zz reporting dashboard stock"); // last in all three lists
    const twoFirst = work.addBlock(misc, "aa reporting dashboard"); // reporting 1, dashboard 2
    // A page and a block sharing one uuid: twice in the stock list, once in the dashboard list.
    const repeated = work.addPage("Stock dashboard pp");
    work.addBlock(misc, "pp stock", { uuid: repeated });
    await runUntilReady();
    const hits = await search(Q3);
    expect(keywordOrder(hits)).toEqual([three, twoFirst, repeated]);
    expect(hits.filter((h) => h.uuid === repeated)).toHaveLength(1);
  });

  it("sends one request per term, then one for the whole phrase, each with limit=20 and types=blocks,pages", async () => {
    work.addBlock(work.addPage("Misc"), "Stock on hand dashboard");
    await runUntilReady();
    const cases: [string, string[]][] = [
      ["stock level reporting dashboard", ["reporting", "dashboard", "stock"]],
      ["When is the car's warrant of fitness due?", ["warrant", "fitness", "car"]],
      ["weekly regional sales figures for the northern warehouses", ["warehouses", "regional", "northern"]],
      ["Stock LEVEL dashboard", ["dashboard", "stock", "level"]],
    ];
    for (const [q, terms] of cases) {
      expect(distinctiveTerms(q), q).toEqual(terms);
      work.searchRequests = [];
      await search(q);
      expect(requested(), q).toEqual([...terms, q].map((t) => [t, "20", "blocks,pages"]));
    }
  });

  it("caps the keyword list at 50 before blocksFor, and the tag filter runs on what is kept", async () => {
    const misc = work.addPage("Misc");
    const pad = (i: number) => String(i).padStart(2, "0");
    // 30 blocks match two terms each and fill every term's 20 results; 25 blocks hold the whole
    // phrase, sort after them in every term list, and the phrase search answers 20. 20 + 30 = 50,
    // the most the leg can return.
    const seeded = new Map<string, string>();
    const add = (text: string, tags: string[] = []) => seeded.set(text, work.addBlock(misc, text, { tags }));
    for (const pair of ["reporting dashboard", "dashboard stock", "reporting stock"]) {
      for (let i = 0; i < 10; i++) add(`a ${pair} ${pad(i)}`, pair === "reporting stock" && i === 9 ? ["cut"] : []);
    }
    for (let i = 0; i < 25; i++) add(`z ${Q3} ${pad(i)}`, i === 0 || i === 24 ? ["cut"] : []);
    await runUntilReady();
    const binds: unknown[][] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.includes("json_each")) return statement;
            return new Proxy(statement, {
              get(st, p) {
                if (p === "bind") return (...args: unknown[]) => (binds.push(args), st.bind(...args));
                const value = Reflect.get(st, p);
                return typeof value === "function" ? value.bind(st) : value;
              },
            });
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const e = { ...semanticEnv(), DB: db } as Env;
    const hits = await search(Q3, {}, e);
    expect(binds).toHaveLength(1);
    const keywordUuids = JSON.parse(binds[0][2] as string) as string[];
    expect(keywordUuids).toHaveLength(50);
    expect(Math.max(...hits.map((h) => h["keyword-rank"] ?? 0))).toBeLessThanOrEqual(50);
    // The phrase list comes first, then the two-term matches.
    expect(keywordUuids[0]).toBe(seeded.get(`z ${Q3} 00`));
    expect(keywordUuids[20]).toBe(seeded.get("a reporting dashboard 00"));
    expect(keywordUuids).not.toContain(seeded.get(`z ${Q3} 24`));
    // The tag filter runs on the kept list: the tagged block the phrase search did not return is not a keyword hit.
    const tagged = await search(Q3, { tag: "cut" });
    expect(keywordOrder(tagged)).toEqual([seeded.get(`z ${Q3} 00`), seeded.get("a reporting stock 09")]);
    const late = tagged.find((h) => h.uuid === seeded.get(`z ${Q3} 24`));
    expect(late?.["keyword-rank"] ?? null).toBeNull();
  });

  it("a query of 2 content words or fewer sends one whole-phrase request with limit 50", async () => {
    work.addBlock(work.addPage("Car"), "Is it the WOF due soon");
    await runUntilReady();
    for (const q of ["stock reporting", "is it the WOF due", "rego", "is it", "dashboard dashboards Dashboard", "Queenstown"]) {
      expect(contentWords(q).length, q).toBeLessThan(RANKED_QUERY_WORDS);
      work.searchRequests = [];
      await search(q);
      expect(requested(), q).toEqual([[q, "50", "blocks,pages"]]);
    }
  });

  it("a failed term names the term; with two failing, the first in term order", async () => {
    work.addBlock(work.addPage("Misc"), "Stock on hand dashboard");
    await runUntilReady();
    const q = "stock level reporting dashboard"; // terms: reporting, dashboard, stock

    work.failSearchFor = "dashboard";
    const one = await callTool(semanticEnv(), "semantic_search", { graph: "work", q });
    expect(one.isError).toBe(true);
    expect(one.text).toBe('keyword search for "dashboard": sync server error (HTTP 500): search for dashboard failed');
    expect(logged().at(-1)).toMatch(/^tool semantic_search graph=work status=http-500 ms=\d+$/);

    // dashboard answers 50 ms after stock, so the first failure in time is stock's.
    work.failSearchFor = ["stock", "dashboard"];
    work.searchDelays.set("dashboard", 50);
    const two = await callTool(semanticEnv(), "semantic_search", { graph: "work", q });
    expect(two.text).toMatch(/^keyword search for "dashboard": /);
    work.failSearchFor = ["stock"];
    expect((await callTool(semanticEnv(), "semantic_search", { graph: "work", q })).text).toMatch(/^keyword search for "stock": /);
    // The whole-phrase search failing alone names the phrase.
    work.failSearchFor = q;
    expect((await callTool(semanticEnv(), "semantic_search", { graph: "work", q })).text).toBe(
      `keyword search for "${q}": sync server error (HTTP 500): search for ${q} failed`,
    );

    // Every request failing names the first term; a whole-phrase query keeps today's text.
    work.failSearchFor = null;
    work.failStatus = 503;
    expect((await callTool(semanticEnv(), "semantic_search", { graph: "work", q })).text).toMatch(/^keyword search for "reporting": sync server error \(HTTP 503\)/);
    expect((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "stock" })).text).toMatch(/^sync server error \(HTTP 503\)/);
  });

  it("a whole-phrase title match keeps keyword-rank 1 when each term matches more than 20 earlier titles", async () => {
    // Each term's 20-result list fills with "A project NN" etc., which sort before the targets.
    const pad = (i: number) => String(i).padStart(2, "0");
    for (const term of ["project", "status", "meeting"]) for (let i = 0; i < 25; i++) work.addPage(`A ${term} ${pad(i)}`);
    const exact = work.addPage("Project status meeting");
    const notes = work.addPage("Notes");
    const within = work.addBlock(notes, "Notes from the project status meeting on Friday");
    const stopworded = work.addPage("Notes about the project status meeting");
    await runUntilReady();
    // An exact title, the phrase inside a block's text, and a phrase with stopwords in a title.
    expect(keywordOrder(await search("Project status meeting")).slice(0, 3)).toEqual([exact, stopworded, within]);
    expect(keywordOrder(await search("about the project status meeting"))[0]).toBe(stopworded);
    // Four content words: "friday" is not one of the three terms, but the phrase still finds the block.
    expect(distinctiveTerms("project status meeting on Friday")).not.toContain("friday");
    expect(keywordOrder(await search("project status meeting on Friday"))[0]).toBe(within);
  });

  it("the warehouse question finds its target through both legs", async () => {
    const page = work.addPage("Warehouse reporting");
    work.addBlock(page, "Dashboards");
    work.addBlock(page, "Reports");
    const target = work.addBlock(page, "Stock on hand dashboard for the Northwind warehouse, refreshed nightly");
    work.addBlock(page, "Sales by region report, sent to the team every Monday");
    work.addBlock(page, "Reorder levels reviewed each quarter");
    await runUntilReady();
    const hits = await search("stock level reporting dashboard", { limit: 5 });
    const found = hits.find((h) => h.uuid === target);
    expect(found).toBeDefined();
    expect(found!["keyword-rank"]).not.toBeNull();
    expect([...found!["found-by"]].sort()).toEqual(["keyword", "semantic"]);
    expect(hits[0].uuid).toBe(target);
  });
});

it("fake embeddings put synonyms near each other", () => {
  const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);
  expect(dot(fakeEmbed("car service"), fakeEmbed("vehicle servicing"))).toBeGreaterThan(0.9);
  expect(dot(fakeEmbed("car service"), fakeEmbed("birthday cake"))).toBe(0);
});

// The fake's getBlocks view=signals must answer as patch 0035 does, or Stage 4's tests prove nothing.
describe("fake signals view", () => {
  const DAY = 86_400_000;
  const STATUS = "user.property/project-status";

  async function signals(ids: string[], query = "&view=signals", graph: FakeGraph = work) {
    const path = `/api/v1/graphs/${encodeURIComponent(graph.graphId)}/blocks?ids=${ids.join(",")}${query}`;
    const res = await fakeSync([work, home]).fetch(`https://sync.internal${path}`, { headers: { Authorization: `Bearer ${graph.token}` } });
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  }

  it("answers found ids in request order with only the five fields, and unknown ids under missing", async () => {
    const page = work.addPage("Pricing");
    const v1 = work.addBlock(page, "Pricing v1", { signals: { ageDays: 400, referenceCount: 0 } });
    const v2 = work.addBlock(page, "Pricing v2", { signals: { ageDays: 10, referenceCount: 3, status: "todo" } });
    const bare = work.addBlock(page, "No signals");
    work.setSignals(page, { ageDays: null, referenceCount: 7 });
    const unknown = nextUuid();
    const before = Date.now();
    const { status, body } = await signals([v2, unknown, page, v1, bare]);
    const after = Date.now();
    expect(status).toBe(200);
    expect(body.missing).toEqual([unknown]);
    expect(body.blocks.map((b: { uuid: string }) => b.uuid)).toEqual([v2, page, v1, bare]);
    for (const b of body.blocks) expect(Object.keys(b).sort()).toEqual(["property-values", "reference-count", "status", "updated-at", "uuid"]);
    const [two, onPage, one, none] = body.blocks;
    expect(two["updated-at"]).toBeGreaterThanOrEqual(before - 10 * DAY);
    expect(two["updated-at"]).toBeLessThanOrEqual(after - 10 * DAY);
    expect(one["updated-at"]).toBeLessThanOrEqual(after - 400 * DAY);
    expect(one["updated-at"]).toBeGreaterThanOrEqual(before - 400 * DAY);
    expect([two["reference-count"], two.status]).toEqual([3, "todo"]);
    expect(onPage).toEqual({ uuid: page, "updated-at": null, "reference-count": 7, status: null, "property-values": null });
    expect(none).toEqual({ uuid: bare, "updated-at": null, "reference-count": 0, status: null, "property-values": null });
    // Reversed and swapped orders come back in the order asked.
    expect((await signals([bare, v1, page, v2])).body.blocks.map((b: { uuid: string }) => b.uuid)).toEqual([bare, v1, page, v2]);
    expect((await signals([v1, v2])).body.blocks.map((b: { uuid: string }) => b.uuid)).toEqual([v1, v2]);
  });

  it("caps reference-count at 1000", async () => {
    const page = work.addPage("Tags");
    const ids = [999, 1000, 1001, 5000].map((n) => work.addBlock(page, `refs ${n}`, { signals: { referenceCount: n } }));
    const { status, body } = await signals(ids);
    expect(status).toBe(200);
    expect(body.blocks.map((b: Record<string, number>) => b["reference-count"])).toEqual([999, 1000, 1000, 1000]);
  });

  it("takes at most 100 ids, refuses a duplicate or a malformed id", async () => {
    const hundred = Array.from({ length: 100 }, () => nextUuid());
    const ok = await signals(hundred);
    expect(ok.status).toBe(200);
    expect(ok.body.missing).toHaveLength(100);
    expect(await signals([...hundred, nextUuid()])).toEqual({ status: 400, body: { error: "at most 100 ids" } });
    const id = nextUuid();
    expect(await signals([id, id.toUpperCase()])).toEqual({ status: 400, body: { error: "duplicate id" } });
    expect(await signals(["not-a-uuid"])).toEqual({ status: 400, body: { error: "ids must be a comma-separated list of UUIDs" } });
    expect(await signals([])).toEqual({ status: 400, body: { error: "ids must be a comma-separated list of UUIDs" } });
  });

  it("reads property values from the block, else its page, else []", async () => {
    const office = work.addPage("Office move plan");
    work.setSignals(office, { properties: { [STATUS]: ["Archived"] } });
    const inherits = work.addBlock(office, "Move in March");
    const sibling = work.addBlock(office, "Move in June", { signals: { properties: { [STATUS]: ["Active"] } } });
    const emptyOwn = work.addBlock(office, "Empty own list", { signals: { properties: { [STATUS]: [] } } });
    const plain = work.addPage("Plain");
    const bare = work.addBlock(plain, "Nothing anywhere", { signals: { properties: { "user.property/other": ["x"] } } });
    const { status, body } = await signals([inherits, sibling, emptyOwn, office, bare, plain], `&view=signals&property=${encodeURIComponent(STATUS)}`);
    expect(status).toBe(200);
    expect(body.blocks.map((b: Record<string, unknown>) => b["property-values"])).toEqual([
      ["Archived"], ["Active"], ["Archived"], ["Archived"], [], [],
    ]);
  });

  it("gives property-values null for every entry without property", async () => {
    const page = work.addPage("Office");
    work.setSignals(page, { properties: { [STATUS]: ["Archived"] } });
    const block = work.addBlock(page, "Move", { signals: { properties: { [STATUS]: ["Active"] } } });
    const { status, body } = await signals([block, page]);
    expect(status).toBe(200);
    expect(body.blocks.map((b: Record<string, unknown>) => b["property-values"])).toEqual([null, null]);
  });

  it("answers 400 property not found for an ident nothing declares, and [] for one only declared", async () => {
    const page = work.addPage("Office");
    const block = work.addBlock(page, "Move", { signals: { properties: { [STATUS]: ["Active"] } } });
    expect(await signals([block], "&view=signals&property=user.property/x")).toEqual({
      status: 400, body: { error: "property not found: user.property/x" },
    });
    // Declared on another graph only: still not found here.
    home.properties.add("user.property/home-only");
    expect((await signals([block], "&view=signals&property=user.property/home-only")).status).toBe(400);
    // Declared with no values anywhere, or declared by a page's own map: found.
    work.properties.add("user.property/declared");
    expect((await signals([block], "&view=signals&property=user.property/declared")).body.blocks[0]["property-values"]).toEqual([]);
    const other = work.addPage("Other");
    work.setSignals(other, { properties: { "user.property/on-page": ["Yes"] } });
    expect((await signals([block], "&view=signals&property=user.property/on-page")).body.blocks[0]["property-values"]).toEqual([]);
  });

  it("answers 599 for any other view, so an accidental call fails loudly", async () => {
    const block = work.addBlock(work.addPage("P"), "B");
    for (const query of ["", "&view=summary", "&view=outline", "&view=signal"]) {
      expect((await signals([block], query)).status, query).toBe(599);
    }
    expect(work.signalsRequests).toHaveLength(0);
  });

  it("records each signals request, and failSignals answers that status", async () => {
    const block = work.addBlock(work.addPage("P"), "B");
    await signals([block]);
    work.failSignals = 500;
    expect((await signals([block])).status).toBe(500);
    expect(work.signalsRequests.map((u) => u.searchParams.get("ids"))).toEqual([block, block]);
    expect(home.signalsRequests).toHaveLength(0);
    // Other routes are unaffected by failSignals.
    expect((await fakeSync([work]).fetch(`https://sync.internal/api/v1/graphs/${WORK_ID}/search?q=B`, { headers: { Authorization: `Bearer ${WORK_TOKEN}` } })).status).toBe(200);
  });
});

describe("memory ranking (design 2026-11-08 section 3.4)", () => {
  // The numbers below are literals, not the config constants, so a changed constant fails a test.
  const DAY = 86_400_000;
  const NOW = Date.UTC(2026, 10, 8, 12, 0, 0);
  const opts = (over: Partial<MemoryOptions> = {}): MemoryOptions => ({
    now: NOW,
    halfLifeDays: 90,
    demoteTags: [],
    demoteValues: [],
    ...over,
  });
  const signal = (over: Partial<RankingSignal> = {}): RankingSignal => ({
    updatedAt: NOW,
    referenceCount: 0,
    status: null,
    propertyValues: null,
    ...over,
  });
  const aged = (days: number) => signal({ updatedAt: NOW - days * DAY });

  it("halves recency at one half-life, at 90 and at 30 days", () => {
    expect(memoryFactors(aged(0), [], opts()).recency).toBe(1);
    expect(memoryFactors(aged(90), [], opts()).recency).toBeCloseTo(0.5, 12);
    expect(memoryFactors(aged(45), [], opts()).recency).toBeCloseTo(Math.SQRT1_2, 12);
    expect(memoryFactors(aged(30), [], opts({ halfLifeDays: 30 })).recency).toBeCloseTo(0.5, 12);
    expect(memoryFactors(aged(15), [], opts({ halfLifeDays: 30 })).recency).toBeCloseTo(Math.SQRT1_2, 12);
    // Decoy: the same 15-day-old hit at a 90-day half-life is barely aged.
    expect(memoryFactors(aged(15), [], opts()).recency).toBeCloseTo(0.5 ** (1 / 6), 12);
  });

  it("uses a 90-day half-life by default", () => {
    expect(DEFAULT_HALF_LIFE_DAYS).toBe(90);
    expect(memoryFactors(aged(45), [], opts({ halfLifeDays: DEFAULT_HALF_LIFE_DAYS })).recency).toBeCloseTo(Math.SQRT1_2, 12);
  });

  it("floors recency at 0.5, so an old hit found by both legs stays above a fresh one-leg hit", () => {
    expect(memoryFactors(aged(900), [], opts()).recency).toBe(0.5);
    expect(memoryFactors(aged(180), [], opts()).recency).toBe(0.5);
    const ranked = applyMemoryRanking(
      [
        { id: "fresh", score: 1 / 62 },
        { id: "old", score: 2 / 61 },
      ],
      (id) => memoryFactors(id === "old" ? aged(900) : aged(0), [], opts()),
    );
    expect(ranked.map((r) => r.id)).toEqual(["old", "fresh"]);
    expect(ranked[0].final).toBeCloseTo(0.01639, 5);
    expect(ranked[1].final).toBeCloseTo(0.01613, 5);
  });

  it("gives recency 1 for a null or future updated-at, and for a missing signal", () => {
    expect(memoryFactors(signal({ updatedAt: null }), [], opts()).recency).toBe(1);
    expect(memoryFactors(aged(-30), [], opts()).recency).toBe(1);
    expect(memoryFactors(signal({ updatedAt: NOW + 1 }), [], opts()).recency).toBe(1);
    expect(memoryFactors(undefined, [], opts())).toEqual({ recency: 1, importance: 1, demotedBy: [] });
  });

  it("raises importance with references, from exactly 1 at 0 up to 1.5", () => {
    const importance = (referenceCount: number) => memoryFactors(signal({ referenceCount }), [], opts()).importance;
    expect(importance(0)).toBe(1);
    expect(importance(1)).toBeCloseTo(1.1, 12);
    expect(importance(3)).toBeCloseTo(1.2, 12);
    expect(importance(7)).toBeCloseTo(1.3, 12);
    expect(importance(31)).toBeCloseTo(1.5, 12);
    expect(importance(500)).toBe(1.5);
    expect(importance(1000)).toBe(1.5);
    // Equal relevance: three references move a hit above an unreferenced one.
    const ranked = applyMemoryRanking(
      [
        { id: "none", score: 1 / 61 },
        { id: "three", score: 1 / 61 },
      ],
      (id) => memoryFactors(signal({ referenceCount: id === "three" ? 3 : 0 }), [], opts()),
    );
    expect(ranked.map((r) => [r.id, Number(r.importance.toFixed(3))])).toEqual([
      ["three", 1.2],
      ["none", 1],
    ]);
  });

  it("demotes status done and canceled, not todo, doing or none", () => {
    const factors = (status: string | null) => memoryFactors(signal({ status }), [], opts());
    expect(factors("done")).toEqual({ recency: 1, importance: 0.5, demotedBy: ["status:done"] });
    expect(factors("canceled")).toEqual({ recency: 1, importance: 0.5, demotedBy: ["status:canceled"] });
    for (const status of ["todo", "doing", "now", "later", null]) {
      expect(factors(status)).toEqual({ recency: 1, importance: 1, demotedBy: [] });
    }
  });

  it("matches demote_tags against the stored lowercased tags, case-insensitively and whole", () => {
    // The stored list holds the page's tag too, lowercased by the indexer.
    const stored = ["project", "archives"];
    expect(memoryFactors(signal(), stored, opts({ demoteTags: ["Archives"] }))).toEqual({
      recency: 1,
      importance: 0.5,
      demotedBy: ["tag:Archives"],
    });
    expect(memoryFactors(signal(), stored, opts({ demoteTags: ["archive"] })).demotedBy).toEqual([]);
    expect(memoryFactors(signal(), stored, opts({ demoteTags: ["Archive"] })).importance).toBe(1);
    expect(memoryFactors(signal(), ["archive-2024"], opts({ demoteTags: ["archive"] })).demotedBy).toEqual([]);
    // A uuid missing from the signals view is still demoted by its stored tags.
    expect(memoryFactors(undefined, stored, opts({ demoteTags: ["ARCHIVES"] }))).toEqual({
      recency: 1,
      importance: 0.5,
      demotedBy: ["tag:ARCHIVES"],
    });
  });

  it("matches demote_property values case-insensitively against the property values", () => {
    const withValues = (propertyValues: string[] | null) => signal({ propertyValues });
    expect(memoryFactors(withValues(["Done"]), [], opts({ demoteValues: ["done"] }))).toEqual({
      recency: 1,
      importance: 0.5,
      demotedBy: ["property:done"],
    });
    expect(memoryFactors(withValues(["paused", "done"]), [], opts({ demoteValues: ["DONE"] })).demotedBy).toEqual(["property:DONE"]);
    expect(memoryFactors(withValues(["Active"]), [], opts({ demoteValues: ["Done"] })).importance).toBe(1);
    expect(memoryFactors(withValues(["Done soon"]), [], opts({ demoteValues: ["Done"] })).demotedBy).toEqual([]);
    expect(memoryFactors(withValues([]), [], opts({ demoteValues: ["Done"] })).demotedBy).toEqual([]);
    expect(memoryFactors(withValues(null), [], opts({ demoteValues: ["Done"] })).demotedBy).toEqual([]);
    // A tag of the same name is not a property value, and a property value is not a tag.
    expect(memoryFactors(withValues(null), ["done"], opts({ demoteValues: ["Done"] })).demotedBy).toEqual([]);
    expect(memoryFactors(withValues(["archives"]), [], opts({ demoteTags: ["Archives"] })).demotedBy).toEqual([]);
  });

  it("applies the demotion weight once however many rules match, and lists them all in rule order", () => {
    const factors = memoryFactors(
      signal({ status: "done", referenceCount: 3, propertyValues: ["Done"] }),
      ["archives", "old"],
      opts({ demoteTags: ["Old", "Archives"], demoteValues: ["Done"] }),
    );
    expect(factors.importance).toBeCloseTo(0.6, 12);
    expect(factors.demotedBy).toEqual(["status:done", "tag:Old", "tag:Archives", "property:Done"]);
    // The same hit undemoted, so the weight is the only difference.
    expect(memoryFactors(signal({ referenceCount: 3 }), [], opts()).importance).toBeCloseTo(1.2, 12);
  });

  it("multiplies relevance by both factors and sorts stably, so ties keep RRF order", () => {
    const fused = [
      { id: "a", score: 0.04, extra: "kept" },
      { id: "b", score: 0.02 },
      { id: "c", score: 0.02 },
      { id: "d", score: 0.02 },
      { id: "e", score: 0.02 },
      { id: "f", score: 0.01 },
    ];
    // a halves to 0.02 and ties b to e; f gains the most importance (1.5) and still ends last.
    const factorsOf = (id: string) =>
      id === "a" ? memoryFactors(aged(90), [], opts()) : memoryFactors(signal({ referenceCount: id === "f" ? 1000 : 0 }), [], opts());
    const ranked = applyMemoryRanking(fused, factorsOf);
    expect(ranked.map((r) => r.id)).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(ranked[0]).toMatchObject({ id: "a", extra: "kept", relevance: 0.04, recency: 0.5, importance: 1, demotedBy: [] });
    expect(ranked[0].final).toBeCloseTo(0.02, 15);
    expect(ranked[5]).toMatchObject({ relevance: 0.01, importance: 1.5, final: 0.015 });
    // Reversed and swapped input keeps the given order among the ties.
    const reversed = applyMemoryRanking([...fused].reverse(), factorsOf);
    expect(reversed.map((r) => r.id)).toEqual(["e", "d", "c", "b", "a", "f"]);
    const swapped = applyMemoryRanking([fused[2], fused[0], fused[1], fused[5], fused[4], fused[3]], factorsOf);
    expect(swapped.map((r) => r.id)).toEqual(["c", "a", "b", "e", "d", "f"]);
    expect(applyMemoryRanking([], factorsOf)).toEqual([]);
  });

  it("moves a fresher, lower-relevance hit above a stale one and keeps every hit", () => {
    const ranked = applyMemoryRanking(
      [
        { id: "v1", score: 1 / 61 },
        { id: "v2", score: 1 / 62 },
      ],
      (id) => memoryFactors(id === "v1" ? signal({ updatedAt: NOW - 400 * DAY, status: "done" }) : aged(10), [], opts()),
    );
    expect(ranked.map((r) => r.id)).toEqual(["v2", "v1"]);
    expect(ranked[1]).toMatchObject({ relevance: 1 / 61, recency: 0.5, importance: 0.5, demotedBy: ["status:done"] });
  });

  it("caps the signals call at the server's 100-id batch and states its 1,000 reference cap", () => {
    expect(SIGNALS_LIMIT).toBe(100);
    expect(REFERENCE_COUNT_CAP).toBe(1000);
  });
});

describe("memory mode (design 2026-11-08 sections 3.3 to 3.6)", () => {
  // Crafted vectors as in "similarity and ranks": the query is axis 0, so a block's cosine is the
  // value given to `block`. No block or page title contains the query unless a test says so, so the
  // keyword leg is empty and RRF scores are 1/(60 + semantic rank).
  const Q = "northwind";
  const DAY = 86_400_000;
  const STATUS = "user.property/project-status";
  let crafted: CraftedEmbedder;

  beforeEach(() => {
    crafted = new CraftedEmbedder();
    embedder = crafted;
    crafted.vectors.set(Q, axis(0));
  });

  function block(pageTitle: string, pageId: string, text: string, cos: number | null, signals?: FakeSignals): string {
    return craftedBlock(crafted, pageTitle, pageId, text, cos, { signals });
  }

  interface MemoryHit {
    uuid: string;
    text: string;
    score: number;
    relevance?: number;
    recency?: number;
    importance?: number;
    "updated-at"?: string | null;
    "reference-count"?: number;
    "demoted-by"?: string[];
    "found-by": string[];
    "semantic-rank": number | null;
    "keyword-rank": number | null;
  }

  interface MemoryBody {
    rank?: string;
    "half-life-days"?: number;
    results: MemoryHit[];
    index: unknown;
  }

  async function call(args: Record<string, unknown>) {
    return callTool(semanticEnv(), "semantic_search", { graph: "work", q: Q, limit: 50, ...args });
  }

  async function search(args: Record<string, unknown> = {}): Promise<MemoryBody> {
    const result = await call(args);
    expect(result.isError, result.text).toBe(false);
    return JSON.parse(result.text);
  }

  const order = (body: MemoryBody) => body.results.map((r) => r.uuid);
  const idsSent = (graph: FakeGraph = work) => graph.signalsRequests.map((u) => u.searchParams.get("ids")?.split(","));

  it("relevance mode makes no signals request and its JSON is unchanged", async () => {
    const stock = work.addPage("Stock");
    const fresh = block("Stock", stock, "Pallet count for aisle four", 0.9, { ageDays: 0, referenceCount: 31 });
    const stale = block("Stock", stock, "Forklift service due", 0.8, { ageDays: 900, status: "done" });
    const page = work.addPage("Northwind warehouse");
    work.setSignals(page, { ageDays: 5, referenceCount: 2 });
    await runUntilReady();
    const plain = await call({});
    const explicit = await call({ rank: "relevance" });
    expect(explicit.text).toBe(plain.text);
    // The exact output relevance mode gave before memory ranking existed.
    expect(JSON.parse(plain.text)).toEqual({
      results: [
        { uuid: fresh, resource: "blocks", page: "Stock", "page-id": pageOf(fresh), breadcrumb: [], text: "Pallet count for aisle four", score: 0.01639, "found-by": ["semantic"], similarity: 0.9, "semantic-rank": 1, "keyword-rank": null },
        { uuid: page, resource: "pages", text: "Northwind warehouse", score: 0.01639, "found-by": ["keyword"], similarity: null, "semantic-rank": null, "keyword-rank": 1 },
        { uuid: stale, resource: "blocks", page: "Stock", "page-id": pageOf(stale), breadcrumb: [], text: "Forklift service due", score: 0.01613, "found-by": ["semantic"], similarity: 0.8, "semantic-rank": 2, "keyword-rank": null },
      ],
      index: { status: "ready", blocks: 2 },
    });
    expect(work.signalsRequests).toHaveLength(0);
    // rank is a declared argument whose default is relevance.
    const tool = (await rpc(semanticEnv(), "tools/list", {})).tools.find((t: { name: string }) => t.name === "semantic_search");
    expect(tool.inputSchema.properties.rank).toMatchObject({ enum: ["relevance", "memory"], default: "relevance" });
    expect(tool.inputSchema.required).not.toContain("rank");
  });

  it("memory mode makes exactly one signals request with the de-duplicated union, semantic first, in either leg order", async () => {
    // Two spellings of the query: the keyword leg lowercases both, but each has its own vector, and
    // the two semantic candidates swap places between them.
    const LOWER = Q;
    const UPPER = "Northwind";
    crafted.vectors.set(UPPER, axis(4));
    const vec = (at0: number, at4: number) => {
      const v = new Array<number>(DIMENSIONS).fill(0);
      v[0] = at0;
      v[4] = at4;
      v[5] = Math.sqrt(1 - at0 * at0 - at4 * at4);
      return v;
    };
    const notes = work.addPage("Notes");
    // "Northwind alpha plan" is found by both legs; the page and "Northwind invoice" by title only.
    const both = craftedBlock(crafted, "Notes", notes, "Northwind alpha plan", vec(0.7, 0.6));
    const meaning = craftedBlock(crafted, "Notes", notes, "Quarterly stock count", vec(0.9, 0.3));
    const titled = work.addPage("Northwind contacts");
    const invoice = craftedBlock(crafted, "Notes", notes, "Northwind invoice", null);
    await runUntilReady();
    const body = await search({ q: LOWER, rank: "memory" });
    expect(work.signalsRequests).toHaveLength(1);
    const [request] = work.signalsRequests;
    expect(request.searchParams.get("view")).toBe("signals");
    expect(request.searchParams.has("property")).toBe(false);
    // Semantic order (meaning, both), then keyword order (page, then blocks by title) without repeats.
    expect(idsSent()).toEqual([[meaning, both, titled, invoice]]);
    expect(new Set(order(body))).toEqual(new Set([meaning, both, titled, invoice]));

    // The other spelling swaps the semantic order, and the request follows it.
    work.signalsRequests = [];
    await search({ q: UPPER, rank: "memory" });
    expect(idsSent()).toEqual([[both, meaning, titled, invoice]]);
  });

  it("sends at most 100 ids, the 50 semantic candidates first, when the keyword leg returns more than asked", async () => {
    const filler = work.addPage("Filler");
    const semantic: string[] = [];
    for (let i = 0; i < 50; i++) semantic.push(block("Filler", filler, `filler line ${i}`, 0.99 - i * 0.01));
    const titles = Array.from({ length: 60 }, (_, i) => work.addPage(`Northwind page ${String(i).padStart(2, "0")}`));
    await runUntilReady();
    // A sync server that ignores the limit: 60 keyword hits.
    const search60 = work.search.bind(work);
    work.search = (url: URL) => {
      const wide = new URL(url);
      wide.searchParams.set("limit", "1000");
      return search60(wide);
    };
    const body = await search({ rank: "memory" });
    expect(work.signalsRequests).toHaveLength(1);
    const [ids] = idsSent();
    expect(ids).toHaveLength(100);
    expect(ids!.slice(0, 50)).toEqual(semantic);
    expect(ids!.slice(50)).toEqual(titles.slice(0, 50));
    expect(work.signalsRequests).toHaveLength(1);
    expect(body.results).toHaveLength(50);
  });

  it("makes no signals request when neither leg found anything", async () => {
    block("Stock", work.addPage("Stock"), "Pallet count", null);
    await runUntilReady();
    const body = await search({ rank: "memory" });
    expect(body.results).toEqual([]);
    expect(body.rank).toBe("memory");
    expect(work.signalsRequests).toHaveLength(0);
  });

  it("slices after the re-rank: a hit 11th by relevance and 1st by memory is returned at limit 10", async () => {
    const page = work.addPage("Stock");
    const stale = Array.from({ length: 10 }, (_, i) => block("Stock", page, `Stale stock note ${i}`, 0.9 - i * 0.005, { ageDays: 900 }));
    const fresh = block("Stock", page, "Fresh stock note", 0.8, { ageDays: 0, referenceCount: 31 });
    await runUntilReady();
    const relevance = await search({ limit: 10 });
    expect(order(relevance)).toEqual(stale);
    const memory = await search({ rank: "memory", limit: 10 });
    expect(memory.results).toHaveLength(10);
    expect(memory.results[0]).toMatchObject({ uuid: fresh, "semantic-rank": 11, relevance: 0.01408, recency: 1, importance: 1.5, score: 0.02113 });
    expect(order(memory).slice(1)).toEqual(stale.slice(0, 9));
  });

  it("reports score as the product, relevance, the factors, updated-at, reference-count and demoted-by, with rank and half-life-days", async () => {
    const page = work.addPage("Stock");
    const aged = block("Stock", page, "Pallet count for aisle four", 0.9, { ageDays: 45, referenceCount: 3, status: "done" });
    const undated = block("Stock", page, "Forklift service due", 0.8, { ageDays: null, referenceCount: 1500 });
    const titled = work.addPage("Northwind warehouse");
    work.setSignals(titled, { ageDays: 0 });
    await runUntilReady();
    const before = Date.now();
    const body = await search({ rank: "memory" });
    const after = Date.now();
    expect(Object.keys(body)).toEqual(["rank", "half-life-days", "results", "index"]);
    expect(body).toMatchObject({ rank: "memory", "half-life-days": 90 });
    const byUuid = new Map(body.results.map((r) => [r.uuid, r]));
    // 1/61 x 0.5^(45/90) x 1.2 x 0.5 = 0.0069551.
    expect(byUuid.get(aged)).toMatchObject({
      score: 0.00696, relevance: 0.01639, recency: 0.707, importance: 0.6, "reference-count": 3, "demoted-by": ["status:done"], "semantic-rank": 1,
    });
    const stamp = Date.parse(byUuid.get(aged)!["updated-at"]!);
    expect(new Date(stamp).toISOString()).toBe(byUuid.get(aged)!["updated-at"]);
    expect(stamp).toBeGreaterThanOrEqual(before - 45 * DAY);
    expect(stamp).toBeLessThanOrEqual(after - 45 * DAY);
    // 1/62 x 1 x 1.5, the reference count as the server capped it.
    expect(byUuid.get(undated)).toMatchObject({
      score: 0.02419, relevance: 0.01613, recency: 1, importance: 1.5, "updated-at": null, "reference-count": 1000, "demoted-by": [],
    });
    expect(byUuid.get(titled)).toMatchObject({ score: 0.01639, relevance: 0.01639, recency: 1, importance: 1, "reference-count": 0, "demoted-by": [] });
    expect(order(body)).toEqual([undated, titled, aged]);
    for (const hit of body.results) {
      expect(Object.keys(hit).slice(-6)).toEqual(["relevance", "recency", "importance", "updated-at", "reference-count", "demoted-by"]);
    }

    // half_life_days 30: 45 days is 1.5 half-lives, floored at 0.5.
    const short = await search({ rank: "memory", half_life_days: 30 });
    expect(short["half-life-days"]).toBe(30);
    expect(short.results.find((r) => r.uuid === aged)).toMatchObject({ recency: 0.5, score: 0.00492 });
    // half_life_days 3650: barely aged.
    const long = await search({ rank: "memory", half_life_days: 3650 });
    expect(long.results.find((r) => r.uuid === aged)).toMatchObject({ recency: 0.991 });
  });

  it("gives a uuid the signals view lists as missing neutral factors and keeps it", async () => {
    const page = work.addPage("Stock");
    const gone = block("Stock", page, "Pallet count for aisle four", 0.9, { ageDays: 900, referenceCount: 7, status: "done" });
    const kept = block("Stock", page, "Forklift service due", 0.8, { ageDays: 900 });
    await runUntilReady();
    work.remove(gone, { silently: true });
    const body = await search({ rank: "memory" });
    expect(idsSent()).toEqual([[gone, kept]]);
    expect(order(body)).toEqual([gone, kept]);
    expect(body.results[0]).toMatchObject({
      score: 0.01639, relevance: 0.01639, recency: 1, importance: 1, "updated-at": null, "reference-count": 0, "demoted-by": [],
    });
    expect(body.results[1]).toMatchObject({ recency: 0.5, importance: 1 });
  });

  it("sends demote_property as property and demotes by its values; demote_tags demotes by a page tag, read from the index", async () => {
    const archived = work.addPage("Old office", ["Archives"]);
    const current = work.addPage("New office");
    const tagged = block("Old office", archived, "Queen Street lease", 0.9, { ageDays: 0 });
    const valued = block("New office", current, "Fit-out quote", 0.85, { ageDays: 0, properties: { [STATUS]: ["Archived"] } });
    const plain = block("New office", current, "Desk layout", 0.8, { ageDays: 0, properties: { [STATUS]: ["Active"] } });
    await runUntilReady();

    const undemoted = await search({ rank: "memory" });
    expect(order(undemoted)).toEqual([tagged, valued, plain]);
    expect(work.signalsRequests).toHaveLength(1);
    expect(work.signalsRequests[0].searchParams.has("property")).toBe(false);

    work.signalsRequests = [];
    const property = await search({ rank: "memory", demote_property: { property: STATUS, values: ["archived", "Paused"] } });
    expect(work.signalsRequests).toHaveLength(1);
    expect(work.signalsRequests[0].searchParams.get("property")).toBe(STATUS);
    expect(order(property)).toEqual([tagged, plain, valued]);
    expect(property.results.find((r) => r.uuid === valued)).toMatchObject({ importance: 0.5, "demoted-by": ["property:archived"] });
    expect(property.results.find((r) => r.uuid === plain)?.["demoted-by"]).toEqual([]);

    const tags = await search({ rank: "memory", demote_tags: ["ARCHIVES"] });
    expect(order(tags)).toEqual([valued, plain, tagged]);
    expect(tags.results.find((r) => r.uuid === tagged)).toMatchObject({ importance: 0.5, "demoted-by": ["tag:ARCHIVES"] });

    // Both: each demoted once, the undemoted block first.
    const both = await search({ rank: "memory", demote_tags: ["archives"], demote_property: { property: STATUS, values: ["Archived"] } });
    expect(order(both)).toEqual([plain, tagged, valued]);

    // The tag comes from the index's stored tags, so a block the signals view no longer finds is still demoted.
    work.remove(tagged, { silently: true });
    const missing = await search({ rank: "memory", demote_tags: ["archives"] });
    expect(missing.results.find((r) => r.uuid === tagged)).toMatchObject({ "updated-at": null, importance: 0.5, "demoted-by": ["tag:archives"] });
  });

  it("refuses half_life_days, demote_tags and demote_property without rank memory, in argument order, before any call", async () => {
    block("Stock", work.addPage("Stock"), "Pallet count", 0.9);
    await runUntilReady();
    crafted.calls = [];
    index.queries = 0;
    const property = { property: STATUS, values: ["Archived"] };
    const cases: [Record<string, unknown>, string][] = [
      [{ half_life_days: 30 }, 'half_life_days needs rank: "memory"'],
      [{ demote_tags: ["Archives"] }, 'demote_tags needs rank: "memory"'],
      [{ demote_property: property }, 'demote_property needs rank: "memory"'],
      [{ half_life_days: 30, demote_tags: ["Archives"], demote_property: property }, 'half_life_days needs rank: "memory"'],
      [{ demote_property: property, demote_tags: ["Archives"] }, 'demote_tags needs rank: "memory"'],
      [{ demote_property: property, half_life_days: 30 }, 'half_life_days needs rank: "memory"'],
    ];
    for (const [args, message] of cases) {
      for (const rank of [undefined, "relevance"]) {
        const result = await call(rank === undefined ? args : { ...args, rank });
        expect(result, JSON.stringify(args)).toEqual({ isError: true, text: message });
      }
    }
    expect(logged().at(-1)).toMatch(/^tool semantic_search graph=work status=refused ms=\d+$/);
    expect(crafted.calls).toEqual([]);
    expect(index.queries).toBe(0);
    expect(work.searchRequests).toHaveLength(0);
    expect(work.signalsRequests).toHaveLength(0);
  });

  it("still answers what worked before: no options, rank relevance, an empty demote_tags, and every option in memory mode", async () => {
    const page = work.addPage("Stock");
    const top = block("Stock", page, "Pallet count", 0.9, { ageDays: 0 });
    await runUntilReady();
    for (const args of [{}, { rank: "relevance" }, { demote_tags: [] }, { rank: "relevance", demote_tags: [] }]) {
      const body = await search(args);
      expect(order(body), JSON.stringify(args)).toEqual([top]);
      expect(body, JSON.stringify(args)).not.toHaveProperty("rank");
    }
    expect(work.signalsRequests).toHaveLength(0);
    work.properties.add(STATUS);
    const all = await search({
      rank: "memory", half_life_days: 30, demote_tags: [], demote_property: { property: STATUS, values: ["Archived"] },
    });
    expect(order(all)).toEqual([top]);
  });

  it("zod refuses half_life_days, demote_tags and demote_property out of range, and accepts their bounds", async () => {
    const page = work.addPage("Stock");
    block("Stock", page, "Pallet count", 0.9, { properties: { [STATUS]: ["Active"] } });
    await runUntilReady();
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `tag${i}`);
    const values = (n: number) => Array.from({ length: n }, (_, i) => `value${i}`);
    const refused: [string, Record<string, unknown>][] = [
      ["half_life_days", { half_life_days: 0 }],
      ["half_life_days", { half_life_days: 3651 }],
      ["half_life_days", { half_life_days: 1.5 }],
      ["demote_tags", { demote_tags: tags(11) }],
      ["demote_tags", { demote_tags: [""] }],
      ["demote_property", { demote_property: { property: STATUS, values: [] } }],
      ["demote_property", { demote_property: { property: STATUS, values: values(11) } }],
      ["demote_property", { demote_property: { property: STATUS, values: [""] } }],
      ["demote_property", { demote_property: { property: "", values: ["x"] } }],
      ["rank", { rank: "recency" }],
    ];
    for (const [name, args] of refused) {
      const result = await call({ rank: "memory", ...args });
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(result.text, JSON.stringify(args)).toContain(name);
    }
    expect(work.signalsRequests).toHaveLength(0);
    for (const args of [
      { half_life_days: 1 },
      { half_life_days: 3650 },
      { demote_tags: tags(10) },
      { demote_property: { property: STATUS, values: values(10) } },
      { demote_property: { property: STATUS, values: ["x"] } },
    ]) {
      expect((await search({ rank: "memory", ...args })).rank, JSON.stringify(args)).toBe("memory");
    }
    const tool = (await rpc(semanticEnv(), "tools/list", {})).tools.find((t: { name: string }) => t.name === "semantic_search");
    expect(tool.inputSchema.properties.half_life_days).toMatchObject({ type: "integer", minimum: 1, maximum: 3650 });
    expect(tool.inputSchema.properties.demote_tags).toMatchObject({ type: "array", maxItems: 10 });
    expect(tool.inputSchema.properties.demote_property.properties.values).toMatchObject({ minItems: 1, maxItems: 10 });
  });

  it("fails the call when the signals request fails, naming it and keeping the sync status", async () => {
    block("Stock", work.addPage("Stock"), "Pallet count", 0.9);
    await runUntilReady();
    work.failSignals = 500;
    expect(await call({ rank: "memory" })).toEqual({ isError: true, text: "ranking signals: sync server error (HTTP 500): signals failing" });
    expect(logged().at(-1)).toMatch(/^tool semantic_search graph=work status=http-500 ms=\d+$/);
    work.failSignals = null;
    expect(await call({ rank: "memory", demote_property: { property: "user.property/x", values: ["Done"] } })).toEqual({
      isError: true,
      text: "ranking signals: property not found: user.property/x",
    });
    expect(logged().at(-1)).toMatch(/^tool semantic_search graph=work status=http-400 ms=\d+$/);
    // Relevance mode never asks, so a failing signals view doesn't touch it.
    work.failSignals = 500;
    expect((await call({})).isError).toBe(false);
    expect(work.signalsRequests).toHaveLength(2);
  });

  it("costs two embedding calls (the query, then the hit sections' blocks), one Vectorize query, the same searches and D1 statements, and one signals request", async () => {
    const page = work.addPage("Stock");
    block("Stock", page, "Pallet count for aisle four", 0.9, { ageDays: 10 });
    work.addPage("Northwind warehouse");
    await runUntilReady();
    const statements: string[] = [];
    const db = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "prepare") return (sql: string) => (statements.push(sql), target.prepare(sql));
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const measure = async (args: Record<string, unknown>) => {
      statements.length = 0;
      crafted.calls = [];
      index.queries = 0;
      work.searchRequests = [];
      work.signalsRequests = [];
      const result = await callTool({ ...semanticEnv(), DB: db } as Env, "semantic_search", { graph: "work", q: Q, ...args });
      expect(result.isError, result.text).toBe(false);
      return {
        statements: [...statements],
        embeddings: crafted.calls.length,
        queries: index.queries,
        searches: work.searchRequests.map((u) => u.search),
        signals: work.signalsRequests.length,
      };
    };
    const relevance = await measure({});
    work.properties.add("user.property/x");
    const memory = await measure({
      rank: "memory", half_life_days: 30, demote_tags: ["x"], demote_property: { property: "user.property/x", values: ["y"] },
    });
    expect(relevance).toMatchObject({ embeddings: 2, queries: 1, signals: 0 });
    expect(relevance.searches).toHaveLength(1);
    expect(memory).toEqual({ ...relevance, signals: 1 });
    expect(relevance.statements.filter((sql) => sql.includes("semantic_"))).toHaveLength(3);
  });
});

describe("updated_after (design 2026-11-08 sections 3.3 and 3.6)", () => {
  // Crafted vectors as in "memory mode": the query is axis 0, so a block's cosine is the value given
  // to `block`, and only titles containing "northwind" are keyword hits.
  const Q = "northwind";
  const DAY = 86_400_000;
  let crafted: CraftedEmbedder;

  beforeEach(() => {
    crafted = new CraftedEmbedder();
    embedder = crafted;
    crafted.vectors.set(Q, axis(0));
  });

  function block(pageTitle: string, pageId: string, text: string, cos: number | null, signals?: FakeSignals, tags?: string[]): string {
    return craftedBlock(crafted, pageTitle, pageId, text, cos, { signals, tags });
  }

  interface Hit {
    uuid: string;
    score: number;
    relevance?: number;
    "found-by": string[];
    "semantic-rank": number | null;
    "keyword-rank": number | null;
  }

  interface Body {
    rank?: string;
    results: Hit[];
    index: unknown;
    "before-updated-after"?: number;
    "below-min-similarity"?: number;
  }

  async function call(args: Record<string, unknown>) {
    return callTool(semanticEnv(), "semantic_search", { graph: "work", q: Q, limit: 50, ...args });
  }

  async function search(args: Record<string, unknown> = {}): Promise<Body> {
    const result = await call(args);
    expect(result.isError, `${JSON.stringify(args)}: ${result.text}`).toBe(false);
    return JSON.parse(result.text);
  }

  const order = (body: Body) => body.results.map((r) => r.uuid);
  /** The UTC date `days` ago, as YYYY-MM-DD. */
  const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString().slice(0, 10);

  it("drops before fusion and renumbers semantic-rank and keyword-rank; before-updated-after counts both legs", async () => {
    const stock = work.addPage("Stock");
    const oldMeaning = block("Stock", stock, "Pallet count for aisle four", 0.9, { ageDays: 400 });
    const newMeaning = block("Stock", stock, "Forklift service due", 0.8, { ageDays: 1 });
    const oldTitle = work.addPage("Northwind a archive");
    work.setSignals(oldTitle, { ageDays: 400 });
    const newTitle = work.addPage("Northwind b current");
    work.setSignals(newTitle, { ageDays: 1 });
    await runUntilReady();

    const all = await search();
    expect(order(all)).toEqual([oldMeaning, oldTitle, newMeaning, newTitle]);
    expect(all).not.toHaveProperty("before-updated-after");

    const body = await search({ updated_after: daysAgo(30) });
    expect(Object.keys(body)).toEqual(["results", "index", "before-updated-after"]);
    expect(body["before-updated-after"]).toBe(2);
    expect(body.results).toEqual([
      expect.objectContaining({ uuid: newMeaning, score: 0.01639, "semantic-rank": 1, "keyword-rank": null, "found-by": ["semantic"] }),
      expect.objectContaining({ uuid: newTitle, score: 0.01639, "semantic-rank": null, "keyword-rank": 1, "found-by": ["keyword"] }),
    ]);
  });

  it("counts a dropped hit both searches found once, and keeps one both found at both ranks", async () => {
    const notes = work.addPage("Notes");
    const oldBoth = block("Notes", notes, "Northwind alpha plan", 0.9, { ageDays: 400 });
    const newBoth = block("Notes", notes, "Northwind beta plan", 0.8, { ageDays: 1 });
    await runUntilReady();
    const body = await search({ updated_after: daysAgo(30) });
    expect(body["before-updated-after"]).toBe(1);
    expect(body.results).toEqual([
      expect.objectContaining({ uuid: newBoth, score: 0.03279, "semantic-rank": 1, "keyword-rank": 1, "found-by": ["semantic", "keyword"] }),
    ]);
    expect(order(await search())).toEqual([oldBoth, newBoth]);
  });

  it("drops a missing uuid and one with no updated-at; keeps a hit exactly at the boundary, for a date, a Z time and an offset", async () => {
    const page = work.addPage("Stock");
    const midnight = Date.parse("2026-11-08T00:00:00Z");
    const ten = Date.parse("2026-11-08T10:00:00Z");
    const atMidnight = block("Stock", page, "At midnight", 0.95, { updatedAt: midnight });
    const beforeMidnight = block("Stock", page, "Just before midnight", 0.94, { updatedAt: midnight - 1 });
    const atTen = block("Stock", page, "At ten", 0.93, { updatedAt: ten });
    const beforeTen = block("Stock", page, "Just before ten", 0.92, { updatedAt: ten - 1 });
    const undated = block("Stock", page, "Never dated", 0.91, { ageDays: null });
    const gone = block("Stock", page, "Deleted since indexed", 0.9, { ageDays: 0 });
    await runUntilReady();
    work.remove(gone, { silently: true });

    const all = await search();
    expect(order(all)).toEqual([atMidnight, beforeMidnight, atTen, beforeTen, undated, gone]);

    const date = await search({ updated_after: "2026-11-08" });
    expect(order(date)).toEqual([atMidnight, atTen, beforeTen]);
    expect(date["before-updated-after"]).toBe(3);
    expect(date.results.map((r) => r["semantic-rank"])).toEqual([1, 2, 3]);

    for (const at of ["2026-11-08T10:00:00Z", "2026-11-08T10:00:00.000Z", "2026-11-08T23:00:00+13:00", "2026-11-08T05:00:00-05:00"]) {
      const body = await search({ updated_after: at });
      expect(order(body), at).toEqual([atTen]);
      expect(body["before-updated-after"], at).toBe(5);
    }
    // A millisecond later drops the hit at the boundary too.
    const later = await search({ updated_after: "2026-11-08T10:00:00.001Z" });
    expect(order(later)).toEqual([]);
    expect(later["before-updated-after"]).toBe(6);
  });

  it("runs after tag and before min_similarity; neither count includes the other filter's drops", async () => {
    const trips = work.addPage("Trips");
    const fresh = block("Trips", trips, "Queenstown itinerary", 0.9, { ageDays: 1 }, ["Travel"]);
    const oldTagged = block("Trips", trips, "Northwind trip", 0.8, { ageDays: 400 }, ["Travel"]);
    const oldWeakTagged = block("Trips", trips, "Wanaka hut booking", 0.1, { ageDays: 400 }, ["Travel"]);
    const weakTagged = block("Trips", trips, "Te Anau ferry", 0.2, { ageDays: 1 }, ["Travel"]);
    const oldUntagged = block("Trips", trips, "Northwind invoice", 0.85, { ageDays: 400 });
    const untaggedPage = work.addPage("Northwind archive");
    work.setSignals(untaggedPage, { ageDays: 400 });
    await runUntilReady();

    const tagOnly = await search({ tag: "travel" });
    expect(new Set(order(tagOnly))).toEqual(new Set([fresh, oldTagged, oldWeakTagged, weakTagged]));
    expect(order(await search())).toContain(oldUntagged);

    const body = await search({ tag: "travel", updated_after: daysAgo(30), min_similarity: 0.5 });
    expect(order(body)).toEqual([fresh]);
    // oldTagged (both legs) and oldWeakTagged: not oldUntagged or the page, which the tag removed first.
    expect(body["before-updated-after"]).toBe(2);
    // weakTagged only: oldWeakTagged is below 0.5 too, but updated_after removed it first.
    expect(body["below-min-similarity"]).toBe(1);
    expect(Object.keys(body)).toEqual(["results", "index", "before-updated-after", "below-min-similarity"]);
  });

  it("relevance mode with it makes one signals request and keeps score as RRF; without it none; memory mode still makes one", async () => {
    const stock = work.addPage("Stock");
    const fresh = block("Stock", stock, "Pallet count for aisle four", 0.9, { ageDays: 1, referenceCount: 31, status: "done" });
    const stale = block("Stock", stock, "Forklift service due", 0.8, { ageDays: 400 });
    const title = work.addPage("Northwind warehouse");
    work.setSignals(title, { ageDays: 2 });
    await runUntilReady();

    await search();
    await search({ tag: "stock", min_similarity: 0.5 });
    await search({ rank: "relevance" });
    expect(work.signalsRequests).toHaveLength(0);

    const body = await search({ updated_after: daysAgo(30) });
    expect(work.signalsRequests).toHaveLength(1);
    const [request] = work.signalsRequests;
    expect(request.searchParams.get("view")).toBe("signals");
    expect(request.searchParams.has("property")).toBe(false);
    expect(request.searchParams.get("ids")?.split(",")).toEqual([fresh, stale, title]);
    expect(body).not.toHaveProperty("rank");
    expect(body.results).toEqual([
      { uuid: fresh, resource: "blocks", page: "Stock", "page-id": pageOf(fresh), breadcrumb: [], text: "Pallet count for aisle four", score: 0.01639, "found-by": ["semantic"], similarity: 0.9, "semantic-rank": 1, "keyword-rank": null },
      { uuid: title, resource: "pages", text: "Northwind warehouse", score: 0.01639, "found-by": ["keyword"], similarity: null, "semantic-rank": null, "keyword-rank": 1 },
    ]);

    work.signalsRequests = [];
    const memory = await search({ rank: "memory", updated_after: daysAgo(30) });
    expect(work.signalsRequests).toHaveLength(1);
    expect(Object.keys(memory)).toEqual(["rank", "half-life-days", "results", "index", "before-updated-after"]);
    expect(memory["before-updated-after"]).toBe(1);
    expect(new Set(order(memory))).toEqual(new Set([fresh, title]));
    expect(memory.results.find((r) => r.uuid === fresh)).toMatchObject({ relevance: 0.01639, "semantic-rank": 1 });

    // A failed signals request fails a relevance-mode call that needs it.
    work.failSignals = 500;
    expect(await call({ updated_after: daysAgo(30) })).toEqual({ isError: true, text: "ranking signals: sync server error (HTTP 500): signals failing" });
  });

  it("emptying the semantic leg leaves keyword hits only, ranked from 1; emptying both leaves none, counted", async () => {
    const stock = work.addPage("Stock");
    const a = block("Stock", stock, "Pallet count", 0.9, { ageDays: 400 });
    const b = block("Stock", stock, "Forklift service", 0.8, { ageDays: 400 });
    const fresh = work.addPage("Northwind warehouse");
    work.setSignals(fresh, { ageDays: 1 });
    const old = work.addPage("Northwind yard");
    work.setSignals(old, { ageDays: 400 });
    await runUntilReady();
    expect(new Set(order(await search()))).toEqual(new Set([a, b, fresh, old]));

    const body = await search({ updated_after: daysAgo(30) });
    expect(body.results).toEqual([expect.objectContaining({ uuid: fresh, "keyword-rank": 1, "semantic-rank": null, score: 0.01639 })]);
    expect(body["before-updated-after"]).toBe(3);

    const none = await search({ updated_after: new Date(Date.now() - DAY / 2).toISOString() });
    expect(none.results).toEqual([]);
    expect(none["before-updated-after"]).toBe(4);
  });

  it("validation: refuses what isn't YYYY-MM-DD or a full ISO date-time with seconds and a zone, before any call; accepts the rest", async () => {
    block("Stock", work.addPage("Stock"), "Pallet count", 0.9, { ageDays: 1 });
    await runUntilReady();
    crafted.calls = [];
    index.queries = 0;
    const refused = [
      "2026-02-30", // no such day
      "2027-02-29", // not a leap year
      "2026-13-01", // no such month
      "2026-11-8", // unpadded
      "yesterday",
      "",
      "1762560000000", // a bare integer (epoch ms)
      "2026-11-08T10:00", // no seconds, no zone
      "2026-11-08T10:00:00", // no zone
      "2026-11-08T10:00Z", // no seconds
      "2026-11-08 10:00:00Z", // a space for T
      "2026-11-08T24:00:00Z",
      "2026-11-08T10:60:00Z",
      "2026-11-08T10:00:00+1300", // offset without a colon
      "2026-02-30T10:00:00Z", // no such day, with a time
      "Sun, 08 Nov 2026 10:00:00 GMT", // Date.parse accepts it, ISO doesn't
    ];
    for (const value of refused) {
      for (const rank of ["relevance", "memory"]) {
        expect(await call({ updated_after: value, rank }), value).toEqual({ isError: true, text: "updated_after: not an ISO date" });
      }
    }
    expect(logged().at(-1)).toMatch(/^tool semantic_search graph=work status=refused ms=\d+$/);
    // Not a string at all: zod refuses it by name.
    const number = await call({ updated_after: 20261108 });
    expect(number.isError).toBe(true);
    expect(number.text).toContain("updated_after");
    expect(crafted.calls).toEqual([]);
    expect(index.queries).toBe(0);
    expect(work.searchRequests).toHaveLength(0);
    expect(work.signalsRequests).toHaveLength(0);

    for (const value of ["2026-11-08", "2028-02-29", "2026-11-08T10:00:00Z", "2026-11-08T10:00:00.5Z", "2026-11-08T23:00:00+13:00", "2026-11-08T05:00:00-05:00"]) {
      const body = await search({ updated_after: value });
      expect(body["before-updated-after"], value).toBeTypeOf("number");
    }
    const tool = (await rpc(semanticEnv(), "tools/list", {})).tools.find((t: { name: string }) => t.name === "semantic_search");
    expect(tool.inputSchema.properties.updated_after).toMatchObject({ type: "string" });
    expect(tool.inputSchema.required).not.toContain("updated_after");
  });
});

// Section embeddings (spec 2026-12-03 sections 3.3 to 3.6, plan 2026-12-18 stage 3). The feed step
// stores rows and marks pages dirty; the section step embeds each dirty page's sections. Real D1 with
// every migration, the real indexer through runIndexer, the real tools through mcpHandler.
describe("section embeddings (plan 2026-12-18 stage 3)", () => {
  const DAY_MS = 86_400_000;

  interface SectionRowDb {
    vector_id: string;
    page_uuid: string;
    ordinal: number;
    hash: string;
    members: number;
    words: number;
  }

  async function sectionRows(graphId = WORK_ID): Promise<SectionRowDb[]> {
    const { results } = await env.DB.prepare(
      "SELECT vector_id, page_uuid, ordinal, hash, members, words FROM semantic_sections WHERE graph_id = ? ORDER BY page_uuid, ordinal",
    )
      .bind(graphId)
      .all<SectionRowDb>();
    return results;
  }

  async function dirtyRows(graphId = WORK_ID): Promise<{ page_uuid: string; refused: string | null }[]> {
    const { results } = await env.DB.prepare("SELECT page_uuid, refused FROM semantic_dirty WHERE graph_id = ? ORDER BY page_uuid")
      .bind(graphId)
      .all<{ page_uuid: string; refused: string | null }>();
    return results;
  }

  async function retiredRows(graphId = WORK_ID): Promise<string[]> {
    const { results } = await env.DB.prepare("SELECT vector_id FROM semantic_retired_vectors WHERE graph_id = ? ORDER BY vector_id")
      .bind(graphId)
      .all<{ vector_id: string }>();
    return results.map((r) => r.vector_id);
  }

  async function sectionOf(blockUuid: string, graphId = WORK_ID): Promise<string | null> {
    const row = await env.DB.prepare("SELECT section_vector_id FROM semantic_blocks WHERE graph_id = ? AND block_uuid = ?")
      .bind(graphId, blockUuid)
      .first<{ section_vector_id: string | null }>();
    return row?.section_vector_id ?? null;
  }

  /** Each state row's `vectors` equals its sections plus retired rows, and `blocks` its block rows. */
  async function expectExactVectors(): Promise<void> {
    await expectExactCounts();
    const { results } = await env.DB.prepare(
      `SELECT graph_id, vectors,
         (SELECT count(*) FROM semantic_sections x WHERE x.graph_id = s.graph_id)
         + (SELECT count(*) FROM semantic_retired_vectors r WHERE r.graph_id = s.graph_id) AS actual
       FROM semantic_state s`,
    ).all<{ graph_id: string; vectors: number; actual: number }>();
    for (const r of results) expect(r.vectors, r.graph_id).toBe(r.actual);
  }

  /** A run with the given clock and cap, through the real indexer. */
  function runAt(at: number, maxVectors = 10_000, store = semanticStore(), dailySectionBlocks?: number) {
    return runIndexer({ env: testEnv(), graphs: graphs(), store, bindings: bindings(maxVectors, dailySectionBlocks), now: () => at });
  }

  async function drain(graphId = WORK_ID, maxRuns = 40): Promise<number> {
    return runUntilReady(graphId, maxRuns);
  }

  /**
   * The real D1 binding, except that a statement whose SQL matches `fail` throws (alone or in a
   * batch), and every statement's meta is recorded in order.
   */
  function meteredDb(fail: RegExp | null = null) {
    const measured: { sql: string; rowsRead: number; rowsWritten: number }[] = [];
    const sqlOf = new WeakMap<object, string>();
    const record = (sql: string, r: D1Result) => (measured.push({ sql, rowsRead: r.meta.rows_read, rowsWritten: r.meta.rows_written }), r);
    const check = (sql: string) => {
      if (fail?.test(sql)) throw new Error(`D1 failed: ${sql.slice(0, 40)}`);
    };
    const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
      const wrapped = {
        inner: stmt,
        bind: (...v: unknown[]) => wrap(stmt.bind(...v), sql),
        run: async () => (check(sql), record(sql, await stmt.run())),
        all: async () => (check(sql), record(sql, await stmt.all())),
        first: async (column?: string) => {
          check(sql);
          const row = (record(sql, await stmt.all()).results[0] ?? null) as Record<string, unknown> | null;
          return column === undefined || row === null ? row : row[column];
        },
      };
      sqlOf.set(wrapped, sql);
      return wrapped as unknown as D1PreparedStatement;
    };
    const db = {
      prepare: (sql: string) => wrap(env.DB.prepare(sql), sql),
      exec: (sql: string) => env.DB.exec(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        const sqls = statements.map((s) => sqlOf.get(s) ?? "");
        for (const sql of sqls) check(sql);
        const results = await env.DB.batch(statements.map((s) => (s as unknown as { inner: D1PreparedStatement }).inner));
        results.forEach((r, i) => record(sqls[i], r));
        return results;
      },
    } as unknown as D1Database;
    return { db, measured };
  }

  /** A long top-level block: one chunk of its own (two never fit together in 1,500 characters). */
  const longText = (i: number) => `zz chunk ${i} ${"lorem ".repeat(220)}`.trim();

  /**
   * Block rows as the per-block indexer left them before migration 0010 (stored by the real store),
   * their vectors in the fake index under block ids, then migration 0010's copy and reset for that graph.
   */
  async function seed0008Era(graphId: string, pages: { title: string; texts: string[]; tags?: string[] }[]): Promise<{ uuid: string; vectorId: string; pageId: string }[]> {
    const store = semanticStore();
    await store.lease(graphId, 0, 0);
    const fake = graphId === WORK_ID ? work : home;
    const out: { uuid: string; vectorId: string; pageId: string }[] = [];
    const docs = [];
    for (const p of pages) {
      const pageId = fake.addPage(p.title);
      for (const text of p.texts) {
        const tags = p.tags ?? [];
        const uuid = fake.addBlock(pageId, text, { tags });
        const doc = await toDocument(graphId, { uuid, pageId, pageTitle: p.title, breadcrumb: [], text, tags });
        docs.push(doc);
        out.push({ uuid, vectorId: doc.vectorId, pageId });
        await index.upsert([{ id: doc.vectorId, values: fakeEmbed(doc.document), namespace: graphId }]);
      }
    }
    const state = (await store.state(graphId))!;
    await store.commit({ upserts: docs, deleteVectorIds: [], state: { ...state, status: "ready", t: 1, epoch: "epoch-1" } });
    // Migration 0010's copy and reset, for this graph only (the triggers count the copy now that they exist).
    await env.DB.prepare("INSERT INTO semantic_retired_vectors (vector_id, graph_id) SELECT vector_id, graph_id FROM semantic_blocks WHERE graph_id = ?")
      .bind(graphId)
      .run();
    await env.DB.prepare(
      "UPDATE semantic_state SET epoch = NULL, t = NULL, pending_t = NULL, cursor = NULL, last_uuid = NULL, status = 'building', error = NULL WHERE graph_id = ?",
    )
      .bind(graphId)
      .run();
    return out;
  }

  describe("incremental indexing", () => {
    it("one edited child dirties only its page; the next run embeds only that page's changed chunk, within spec 5.2's rows", async () => {
      const alpha = work.addPage("zz Alpha");
      const meetings = work.addBlock(alpha, "zz Meetings");
      work.addBlock(alpha, "zz decision on pricing", { parent: meetings });
      const budget = work.addBlock(alpha, "zz budget review", { parent: meetings });
      const beta = work.addPage("zz Beta");
      work.addBlock(beta, "zz other note");
      await drain();
      expect(embedder.embeddedTexts.sort()).toEqual(
        [
          ...sectionTexts("zz Alpha", [
            { uuid: meetings, breadcrumb: [], text: "zz Meetings" },
            { uuid: "a", breadcrumb: ["zz Meetings"], text: "zz decision on pricing" },
            { uuid: budget, breadcrumb: ["zz Meetings"], text: "zz budget review" },
          ]),
          "zz Beta\n## zz other note",
        ].sort(),
      );
      expect((await sectionRows()).map((s) => s.page_uuid)).toEqual([alpha, beta].sort());
      await expectExactVectors();

      // Freeze the section step (its embedding fails) to see what the feed step marked.
      await expireLeases();
      embedder.calls = [];
      work.edit(budget, "zz budget approved");
      embedder.failWith = new Error("frozen");
      const frozen = meteredDb();
      await runIndexer({ env: testEnv(), graphs: graphs(), store: new SemanticStore(frozen.db), bindings: bindings() });
      expect(await dirtyRows()).toEqual([{ page_uuid: alpha, refused: null }]);

      await expireLeases();
      embedder.failWith = null;
      const { db, measured } = meteredDb();
      await runIndexer({ env: testEnv(), graphs: graphs(), store: new SemanticStore(db), bindings: bindings() });
      expect(embedder.calls).toEqual([
        sectionTexts("zz Alpha", [
          { uuid: meetings, breadcrumb: [], text: "zz Meetings" },
          { uuid: "a", breadcrumb: ["zz Meetings"], text: "zz decision on pricing" },
          { uuid: budget, breadcrumb: ["zz Meetings"], text: "zz budget approved" },
        ]),
      ]);
      expect(await dirtyRows()).toEqual([]);
      expect((await semanticStore().state(WORK_ID))?.status).toBe("ready");
      const start = measured.findIndex((m) => /FROM semantic_dirty WHERE graph_id = \? AND refused IS NULL ORDER BY/.test(m.sql));
      expect(start).toBeGreaterThan(-1);
      const shape = (ms: typeof measured) => ms.map((m) => `${m.rowsRead}/${m.rowsWritten} ${m.sql.replace(/\s+/g, " ").slice(0, 60)}`).join("\n");
      const sum = (ms: typeof measured, k: "rowsRead" | "rowsWritten") => ms.reduce((n, m) => n + m[k], 0);
      const feedEnd = frozen.measured.findIndex((m) => /FROM semantic_dirty WHERE graph_id = \? AND refused IS NULL ORDER BY/.test(m.sql));
      const feed = frozen.measured.slice(0, feedEnd);
      const step = measured.slice(start);
      // Spec 5.2, feed (one edited row on one page): the orphan check 14 (one state row: the state
      // delete 1, the unmark 3, the mark 2, and 2 for each of the four marked-graph statements), the
      // states 1 and the lease 3/1, the lookup of the 1 listed row 3, its retired probe 2, and the
      // batch: the row upsert 1/2, 1 dirty insert for its page 1/2, the state 2/1.
      expect([sum(feed, "rowsRead"), sum(feed, "rowsWritten")], shape(feed)).toEqual([27, 6]);
      // Spec 5.2, busy (1 dirty page of 3 rows, 1 section): dirty select 1, the page's rows 3 + 1, its
      // section row 1 + 1, the two sums 1 each (one state row), the section upsert 1, the members'
      // update 10 (3 json_each values, 3 index probes, 3 rows, 1; none rewritten: the chunk's id is
      // unchanged), the dirty delete 1, the embeds update 1, the EXISTS 0 and the state save 2.
      expect([sum(step, "rowsRead"), sum(step, "rowsWritten")], shape(step)).toEqual([24, 4]);

      // An idle run's section step: one read of the dirty table, nothing written.
      await expireLeases();
      const idle = meteredDb();
      embedder.calls = [];
      await runIndexer({ env: testEnv(), graphs: graphs(), store: new SemanticStore(idle.db), bindings: bindings() });
      const idleStart = idle.measured.findIndex((m) => /FROM semantic_dirty WHERE graph_id = \? AND refused IS NULL ORDER BY/.test(m.sql));
      expect(idleStart).toBeGreaterThan(-1);
      const idleStep = idle.measured.slice(idleStart);
      console.info(`stage 3 idle section step: ${idleStep.map((m) => `${m.rowsRead}/${m.rowsWritten}`).join(" ")}`);
      expect(idleStep).toHaveLength(1);
      expect(idleStep[0].rowsRead).toBeLessThanOrEqual(1);
      expect(idleStep[0].rowsWritten).toBe(0);
      expect(embedder.calls).toEqual([]);
    });

    it("embeds nothing while the full listing runs (t null); then at most 10 pages a run", async () => {
      const pages = Array.from({ length: 12 }, (_, p) => work.addPage(`zz Page ${String(p).padStart(2, "0")}`));
      for (const [p, page] of pages.entries()) for (let i = 0; i < 10; i++) work.addBlock(page, `zz note ${p}-${i}`);
      // 120 blocks: run 1 lists 100 of them and must embed nothing.
      await run();
      expect((await semanticStore().state(WORK_ID))?.t).toBeNull();
      expect(embedder.calls).toEqual([]);
      expect(index.vectors.size).toBe(0);
      expect((await dirtyRows()).length).toBeGreaterThan(0);
      // Run 2 ends the listing; the section step takes 10 of the 12 dirty pages in one call.
      await expireLeases();
      await run();
      expect(embedder.calls).toHaveLength(1);
      expect(embedder.calls[0]).toHaveLength(10);
      expect(await dirtyRows()).toEqual(pages.slice(10).map((page_uuid) => ({ page_uuid, refused: null })));
      expect((await semanticStore().state(WORK_ID))?.status).toBe("building");
      await expireLeases();
      await run();
      expect(embedder.calls).toHaveLength(2);
      expect(embedder.calls[1]).toHaveLength(2);
      expect((await semanticStore().state(WORK_ID))?.status).toBe("ready");
      expect(index.vectors.size).toBe(12);
      await expectExactVectors();
    });

    it("embeds at most 50 chunks a run: the page that would cross 50 waits whole for the next run", async () => {
      const sizes = [20, 25, 15];
      const pages = sizes.map((n, p) => {
        const page = work.addPage(`zz Big ${p}`);
        for (let i = 0; i < n; i++) work.addBlock(page, longText(i));
        return page;
      });
      await run();
      expect((await semanticStore().state(WORK_ID))?.t).not.toBeNull();
      expect(embedder.calls.map((c) => c.length)).toEqual([45]);
      expect(await dirtyRows()).toEqual([{ page_uuid: pages[2], refused: null }]);
      expect((await sectionRows()).filter((s) => s.page_uuid === pages[2])).toEqual([]);
      expect((await semanticStore().state(WORK_ID))?.status).toBe("building");
      await expireLeases();
      await run();
      expect(embedder.calls.map((c) => c.length)).toEqual([45, 15]);
      expect((await semanticStore().state(WORK_ID))?.status).toBe("ready");
      expect(index.vectors.size).toBe(60);
    });

    it("a page with more changed chunks than one call takes is taken alone, in calls of at most 50", async () => {
      const page = work.addPage("zz Huge");
      for (let i = 0; i < 55; i++) work.addBlock(page, longText(i));
      const next = work.addPage("zz Next");
      work.addBlock(next, "zz next note");
      await run();
      await expireLeases();
      await run();
      expect(embedder.calls.map((c) => c.length)).toEqual([50, 5, 1]);
      expect((await sectionRows()).filter((s) => s.page_uuid === page)).toHaveLength(55);
      expect((await semanticStore().state(WORK_ID))?.status).toBe("ready");
    });

    it("a 410 restart over unchanged rows dirties nothing and embeds nothing", async () => {
      const page = work.addPage("zz Alpha");
      work.addBlock(page, "zz one");
      work.addBlock(page, "zz two");
      await drain();
      await expireLeases();
      embedder.calls = [];
      work.reset();
      await run();
      expect(work.feedRequests.at(-1)?.searchParams.get("since")).toBeNull();
      expect(embedder.calls).toEqual([]);
      expect(await dirtyRows()).toEqual([]);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", epoch: "epoch-2" });
      expect(index.vectors.size).toBe(1);
    });
  });

  describe("private, hidden and recycled content (eager delete, Vectorize before D1)", () => {
    function journal() {
      const page = work.addPage("zz Journal");
      const plan = work.addBlock(page, "zz plan the offsite");
      const venue = work.addBlock(page, "zz book the venue", { parent: plan });
      const therapy = work.addBlock(page, "zz therapy notes");
      const deep = work.addBlock(page, "zz deep secret", { parent: therapy });
      return { page, plan, venue, therapy, deep };
    }

    it.each([
      ["a child tagged #PrIvAtE (mixed case)", (j: ReturnType<typeof journal>) => work.tagBlock(j.therapy, "PrIvAtE")],
      ["a block hidden, with its child under the hidden parent", (j: ReturnType<typeof journal>) => work.hide(j.therapy)],
      ["a recycled block", (j: ReturnType<typeof journal>) => work.recycle(j.therapy)],
    ])("%s: the section vector is deleted before the D1 commit, and the rebuilt section lacks its text", async (_label, change) => {
      const j = journal();
      await drain();
      const [before] = await sectionRows();
      expect(index.vectors.has(before.vector_id)).toBe(true);
      expect(embedder.embeddedTexts.join("\n")).toContain("zz therapy notes");

      await expireLeases();
      change(j);
      const cursorBefore = await semanticStore().state(WORK_ID);
      const failing = meteredDb(/DELETE FROM semantic_blocks WHERE vector_id IN/);
      await expect(runAt(Date.now(), 10_000, new SemanticStore(failing.db))).rejects.toThrow(/D1 failed/);
      // Vectorize ran first: the section is gone from the index although D1 kept everything.
      expect(index.vectors.has(before.vector_id)).toBe(false);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ t: cursorBefore?.t, status: cursorBefore?.status });
      expect((await sectionRows()).map((s) => s.vector_id)).toEqual([before.vector_id]);

      await expireLeases();
      embedder.calls = [];
      await drain();
      expect(embedder.embeddedTexts).toEqual(
        sectionTexts("zz Journal", [
          { uuid: j.plan, breadcrumb: [], text: "zz plan the offsite" },
          { uuid: j.venue, breadcrumb: ["zz plan the offsite"], text: "zz book the venue" },
        ]),
      );
      for (const text of embedder.embeddedTexts) {
        expect(text).not.toContain("therapy");
        expect(text).not.toContain("deep secret");
      }
      const body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "offsite venue" })).text);
      expect(body.results.map((r: { uuid: string }) => r.uuid)).toContain(j.venue);
      await expectExactVectors();
    });

    it("a block still holding its retired block vector (before its page is rebuilt): that vector is deleted before the D1 commit", async () => {
      const [secret, open] = await seed0008Era(WORK_ID, [{ title: "zz Era", texts: ["zz era secret", "zz era open"] }]);
      expect(index.vectors.has(secret.vectorId)).toBe(true);
      work.tagBlock(secret.uuid, "private");
      const failing = meteredDb(/DELETE FROM semantic_blocks WHERE vector_id IN/);
      await expect(runAt(Date.now(), 10_000, new SemanticStore(failing.db))).rejects.toThrow(/D1 failed/);
      expect(index.vectors.has(secret.vectorId)).toBe(false);
      expect(index.vectors.has(open.vectorId)).toBe(true);
      await expireLeases();
      await drain();
      expect(await retiredRows()).toEqual([]);
      expect(embedder.embeddedTexts).toEqual(["zz Era\n## zz era open"]);
      await expectExactVectors();
    });

    it("a recycled page: its section is deleted before the D1 commit and nothing is rebuilt for it", async () => {
      const j = journal();
      const other = work.addPage("zz Other");
      work.addBlock(other, "zz unrelated");
      await drain();
      const journalSection = (await sectionRows()).find((s) => s.page_uuid === j.page)!;
      await expireLeases();
      work.recycle(j.page);
      const failing = meteredDb(/DELETE FROM semantic_blocks WHERE vector_id IN/);
      await expect(runAt(Date.now(), 10_000, new SemanticStore(failing.db))).rejects.toThrow(/D1 failed/);
      expect(index.vectors.has(journalSection.vector_id)).toBe(false);
      await expireLeases();
      embedder.calls = [];
      await drain();
      expect(embedder.calls).toEqual([]);
      expect((await sectionRows()).map((s) => s.page_uuid)).toEqual([other]);
      expect((await rows()).length).toBe(1);
      await expectExactVectors();
    });
  });

  describe("moves and tags", () => {
    it("a moved block dirties its old and new page; its old section id is cleared by the feed step, before the pages are rebuilt", async () => {
      const a = work.addPage("zz Alpha");
      const a1 = work.addBlock(a, "zz alpha one");
      const a2 = work.addBlock(a, "zz alpha two");
      const b = work.addPage("zz Beta");
      const b1 = work.addBlock(b, "zz beta one");
      await drain();
      const oldSection = await sectionOf(a2);
      expect(oldSection).not.toBeNull();
      await expireLeases();
      work.move(a2, { pageId: b });
      embedder.failWith = new Error("frozen");
      await run();
      expect(await dirtyRows()).toEqual([a, b].sort().map((page_uuid) => ({ page_uuid, refused: null })));
      expect(await sectionOf(a2)).toBeNull();
      expect(await sectionOf(a1)).toBe(oldSection);

      await expireLeases();
      embedder.failWith = null;
      embedder.calls = [];
      await drain();
      expect(embedder.embeddedTexts.sort()).toEqual(
        [
          ...sectionTexts("zz Alpha", [{ uuid: a1, breadcrumb: [], text: "zz alpha one" }]),
          ...sectionTexts("zz Beta", [
            { uuid: b1, breadcrumb: [], text: "zz beta one" },
            { uuid: a2, breadcrumb: [], text: "zz alpha two" },
          ]),
        ].sort(),
      );
      const bSections = (await sectionRows()).filter((s) => s.page_uuid === b).map((s) => s.vector_id);
      expect(bSections).toContain(await sectionOf(a2));
    });

    it("a change of tags only rewrites the row and dirties nothing", async () => {
      const a = work.addPage("zz Alpha");
      const a1 = work.addBlock(a, "zz alpha one");
      await drain();
      await expireLeases();
      embedder.calls = [];
      work.tagBlock(a1, "ops");
      // Crash the section step's read, so what the feed step marked stays to be seen.
      const failing = meteredDb(/FROM semantic_sections WHERE graph_id = \? AND page_uuid/);
      await runAt(Date.now(), 10_000, new SemanticStore(failing.db)).catch(() => undefined);
      expect(await dirtyRows()).toEqual([]);
      expect((await rows()).find((r) => r.block_uuid === a1)?.tags).toBe('["ops"]');
      expect((await semanticStore().state(WORK_ID))?.status).toBe("ready");
    });

    it("a page whose only top-level block is private has no rows, no dirty row and no section", async () => {
      const secret = work.addPage("zz Secret");
      const top = work.addBlock(secret, "zz therapy", { tags: ["Private"] });
      work.addBlock(secret, "zz session one", { parent: top });
      const open = work.addPage("zz Open");
      work.addBlock(open, "zz open note");
      embedder.failWith = new Error("frozen");
      await run();
      expect(await dirtyRows()).toEqual([{ page_uuid: open, refused: null }]);
      await expireLeases();
      embedder.failWith = null;
      await drain();
      expect((await sectionRows()).map((s) => s.page_uuid)).toEqual([open]);
      expect(embedder.embeddedTexts.join("\n")).not.toContain("therapy");
    });
  });

  describe("limits", () => {
    it("sections a 3,000-row page, refuses 3,001 with the exact reason without blocking ready, and re-sections it once it shrinks", async () => {
      const ok = work.addPage("zz Ok");
      const big = work.addPage("zz Big");
      for (let i = 0; i < 3000; i++) work.addBlock(ok, `zz ${i}`);
      const bigBlocks = Array.from({ length: 3001 }, (_, i) => work.addBlock(big, `zz ${i}`));
      const started = Date.now();
      await drain(WORK_ID, 80);
      console.info(`stage 3 3,000/3,001-row pages drained in ${Date.now() - started} ms`);
      expect(await dirtyRows()).toEqual([{ page_uuid: big, refused: "page has more than 3,000 indexed blocks; the limit is 3,000" }]);
      expect((await sectionRows()).filter((s) => s.page_uuid === ok).length).toBeGreaterThan(0);
      expect((await sectionRows()).filter((s) => s.page_uuid === big)).toEqual([]);
      expect((await semanticStore().state(WORK_ID))?.status).toBe("ready");

      await expireLeases();
      work.remove(bigBlocks[0]);
      work.remove(bigBlocks[1]);
      // The first page's 3,000 section ids used most of the day's block-write budget: a new day.
      await env.DB.exec("UPDATE semantic_state SET blocks_today = 0");
      await drain();
      expect(await dirtyRows()).toEqual([]);
      expect((await sectionRows()).filter((s) => s.page_uuid === big).length).toBeGreaterThan(0);
      await expectExactVectors();
      // Thousands of rows through real D1: about 2 s on CI, and over the default 5 s on a busy runner.
    }, 30_000);

    // Spec 5.4's drain figure, pinned (REVIEW Cost: a row count in a spec is pinned by a test). D1 bills
    // index entries as rows written.
    it("the rebuild's drain writes 4 to 5 D1 rows a block (its retired row and section id, with their indexes)", async () => {
      const written = async (blocks: number, title: string) => {
        await seed0008Era(WORK_ID, [{ title, texts: Array.from({ length: blocks }, (_, i) => `zz ${title} ${i}`) }]);
        const { db, measured } = meteredDb();
        await expireLeases();
        await runAt(Date.now(), 10_000, new SemanticStore(db));
        expect(await dirtyRows()).toEqual([]);
        expect(await retiredRows()).toEqual([]);
        return measured.reduce((n, m) => n + m.rowsWritten, 0);
      };
      const small = await written(20, "zz Era S");
      const large = await written(60, "zz Era L");
      // Measured: 91 rows for a 20-block page and 296 for a 60-block page, listing and state saves
      // included. Spec 5.4 uses 5 a block: about 53k rows for the 10,580 blocks stored on 2026-12-18.
      expect(small).toBeGreaterThanOrEqual(20 * 4);
      expect(small).toBeLessThanOrEqual(20 * 5.2);
      expect(large).toBeGreaterThanOrEqual(60 * 4);
      expect(large).toBeLessThanOrEqual(60 * 5.2);
    });

    // LC-146: the rebuild after migration 0010 writes 4 to 5 D1 rows a block (retired delete, section
    // id and their indexes). A daily cap on the block rows the section step writes keeps a rebuild from
    // spending the day's 100k rows written in one go, whenever the deploy lands.
    it("stops at the daily block-write budget with its own error, leaves the waiting page searchable by its retired vectors, and carries on the next day", async () => {
      const today = Date.UTC(2026, 11, 18, 12);
      const day = new Date(today).toISOString().slice(0, 10);
      const texts = (p: string) => Array.from({ length: 5 }, (_, i) => `zz ${p} block ${i}`);
      const seeded = await seed0008Era(WORK_ID, [{ title: "zz Era A", texts: texts("a") }, { title: "zz Era B", texts: texts("b") }]);
      const pages = [...new Set(seeded.map((r) => r.pageId))].sort();
      // Each page writes 10 block rows (5 retired deletes, 5 section ids): 12 are left of today's budget.
      await env.DB.prepare("UPDATE semantic_state SET embeds_day = ?, blocks_today = ? WHERE graph_id = ?")
        .bind(day, DAILY_SECTION_BLOCKS - 12, WORK_ID)
        .run();
      for (let i = 0; i < 4; i++) {
        await expireLeases();
        await runAt(today);
      }
      expect(await dirtyRows()).toEqual([{ page_uuid: pages[1], refused: null }]);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "building", error: DAILY_BLOCKS_ERROR });
      const counted = await env.DB.prepare("SELECT blocks_today FROM semantic_state WHERE graph_id = ?").bind(WORK_ID).first<{ blocks_today: number }>();
      expect(counted?.blocks_today).toBe(DAILY_SECTION_BLOCKS - 2);
      // The waiting page's block vectors are untouched, so it still answers by meaning.
      const waiting = seeded.filter((r) => r.pageId === pages[1]);
      expect(await retiredRows()).toEqual(waiting.map((r) => r.vectorId).sort());
      const body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: waiting[0].pageId === seeded[0].pageId ? "era a block 3" : "era b block 3", limit: 50 })).text);
      expect(body.results.map((r: { uuid: string }) => r.uuid)).toContain(waiting[3].uuid);

      // The next UTC day starts a new count.
      await expireLeases();
      await runAt(today + DAY_MS);
      expect(await dirtyRows()).toEqual([]);
      expect(await retiredRows()).toEqual([]);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", error: null });
      const next = await env.DB.prepare("SELECT blocks_today FROM semantic_state WHERE graph_id = ?").bind(WORK_ID).first<{ blocks_today: number }>();
      expect(next?.blocks_today).toBe(10);
    });

    // The budget is a setting (connector.semanticSearch.dailySectionBlocks), so the owner can slow a
    // rebuild, speed it up, or pause it with 0.
    it("a budget of 0 pauses the rebuild with its own error: no block row is written, search answers from the retired vectors, and a budget above 0 carries on", async () => {
      const today = Date.UTC(2026, 11, 18, 12);
      const drain = async (budget: number) => {
        for (let i = 0; i < 4; i++) {
          await expireLeases();
          await runAt(today, 10_000, semanticStore(), budget);
        }
      };
      const seeded = await seed0008Era(WORK_ID, [{ title: "zz Era A", texts: Array.from({ length: 5 }, (_, i) => `zz a block ${i}`) }]);
      await drain(0);
      expect(await dirtyRows()).toEqual([{ page_uuid: seeded[0].pageId, refused: null }]);
      expect(await retiredRows()).toEqual(seeded.map((r) => r.vectorId).sort());
      const counted = await env.DB.prepare("SELECT blocks_today FROM semantic_state WHERE graph_id = ?").bind(WORK_ID).first<{ blocks_today: number }>();
      expect(counted?.blocks_today).toBe(0);
      expect(embedder.calls).toEqual([]);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "building", error: SECTIONS_PAUSED_ERROR });
      const paused = semanticEnv("10000", "0");
      const body = JSON.parse((await callTool(paused, "semantic_search", { graph: "work", q: "a block 3", limit: 50 })).text);
      expect(body.results.map((r: { uuid: string }) => r.uuid)).toContain(seeded[3].uuid);
      const status = JSON.parse((await callTool(paused, "semantic_index_status", { graph: "work" })).text);
      expect(status).toMatchObject({ status: "building", error: SECTIONS_PAUSED_ERROR, index: { "daily-section-blocks": 0 } });

      await drain(1);
      expect(await dirtyRows()).toEqual([]);
      expect(await retiredRows()).toEqual([]);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", error: null });
    });

    it("a page that alone writes more block rows than the budget is taken as the day's first, so no budget above 0 holds a page for ever", async () => {
      const today = Date.UTC(2026, 11, 18, 12);
      const texts = (p: string) => Array.from({ length: 5 }, (_, i) => `zz ${p} block ${i}`);
      const seeded = await seed0008Era(WORK_ID, [{ title: "zz Era A", texts: texts("a") }, { title: "zz Era B", texts: texts("b") }]);
      const pages = [...new Set(seeded.map((r) => r.pageId))].sort();
      const drain = async (at: number) => {
        for (let i = 0; i < 4; i++) {
          await expireLeases();
          await runAt(at, 10_000, semanticStore(), 4);
        }
      };
      // Each page writes 10 block rows against a budget of 4: one page a day.
      await drain(today);
      expect(await dirtyRows()).toEqual([{ page_uuid: pages[1], refused: null }]);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "building", error: DAILY_BLOCKS_ERROR });
      await drain(today + DAY_MS);
      expect(await dirtyRows()).toEqual([]);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", error: null });
    });

    // LC-146, 2026-12-19 to 21: in production a write after the embedding failed on every run. The
    // embeds were paid for, nothing was stored or counted, and the retry each minute spent the whole
    // day's 10,000 neurons on the same pages for two days.
    it("a Vectorize upsert that fails after the embedding is recorded with its retry time; the step embeds nothing for the graph until then, a feed page keeps the error, and the retry builds the page", async () => {
      const at = Date.UTC(2026, 11, 20, 12);
      const page = work.addPage("zz Stuck");
      work.addBlock(page, "zz stuck first");
      const original = index.upsert.bind(index);
      index.upsert = async () => {
        throw new Error("vectorize says no");
      };
      const runs = async (from: number, n: number) => {
        for (let i = 0; i < n; i++) {
          await expireLeases();
          await runAt(from + i * 60_000);
        }
      };
      await runs(at, 3);
      const failed = await semanticStore().state(WORK_ID);
      expect(failed?.status).toBe("error");
      expect(failed?.error).toMatch(/^section step failed after embedding 1 sections; retries after 2026-12-20T13:0[0-2]:00\.000Z: Vectorize upsert of 1 vectors failed: vectorize says no$/);
      const embedsAfterFailure = embedder.calls.length;
      expect(embedsAfterFailure).toBe(1);

      // Within the hour: no embedding, and a feed page with a change carries the error over.
      const other = work.addPage("zz Other");
      work.addBlock(other, "zz other note");
      await runs(at + 5 * 60_000, 20);
      expect(embedder.calls.length).toBe(embedsAfterFailure);
      expect((await semanticStore().state(WORK_ID))?.error).toBe(failed?.error);
      expect((await dirtyRows()).length).toBe(2);
      const status = JSON.parse((await callTool(semanticEnv(), "semantic_index_status", { graph: "work" })).text);
      expect(status).toMatchObject({ status: "error", error: failed?.error });

      // After the retry time, with the write working again.
      index.upsert = original;
      await runs(at + SECTION_RETRY_MS + 3 * 60_000, 3);
      expect(await dirtyRows()).toEqual([]);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", error: null });
    });

    // LC-146, 2026-12-31: the cause of the stalled rebuild. Production answered "VECTOR_DELETE_ERROR
    // (code = 40007): too many ids in payload; max id count is 100, got 204" to one step's delete.
    it("a step whose pages hold more than 100 retired block vectors deletes them in calls of at most 100 ids and builds the pages", async () => {
      const today = Date.UTC(2026, 11, 31, 12);
      const texts = (p: string) => Array.from({ length: 102 }, (_, i) => `zz ${p} block ${i}`);
      const seeded = await seed0008Era(WORK_ID, [{ title: "zz Era A", texts: texts("a") }, { title: "zz Era B", texts: texts("b") }]);
      const sizes: number[] = [];
      const original = index.deleteByIds.bind(index);
      index.deleteByIds = async (ids: string[]) => {
        sizes.push(ids.length);
        return original(ids);
      };
      for (let i = 0; i < 6; i++) {
        await expireLeases();
        await runAt(today + i * 60_000);
      }
      index.deleteByIds = original;
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", error: null });
      expect(await dirtyRows()).toEqual([]);
      expect(await retiredRows()).toEqual([]);
      expect(sizes.reduce((n, x) => n + x, 0)).toBe(204);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(VECTORIZE_DELETE_IDS);
      for (const r of seeded) expect(index.vectors.has(r.vectorId), r.vectorId).toBe(false);
    });

    it("a D1 section commit that fails after the embedding is recorded on the graph instead of ending the cron run", async () => {
      const at = Date.UTC(2026, 11, 20, 12);
      const page = work.addPage("zz Stuck");
      work.addBlock(page, "zz stuck first");
      const store = semanticStore();
      store.commitSectionStep = async () => {
        throw new Error("D1_ERROR: too many somethings");
      };
      for (let i = 0; i < 3; i++) {
        await expireLeases();
        await runAt(at + i * 60_000, 10_000, store);
      }
      const failed = await semanticStore().state(WORK_ID);
      expect(failed?.status).toBe("error");
      expect(failed?.error).toMatch(/^section step failed after embedding 1 sections; retries after \S+: D1 section commit of 1 pages failed: D1_ERROR: too many somethings$/);
      expect(embedder.calls.length).toBe(1);
    });

    it("an edit inside a built section counts no block rows: only rows whose section id changes are written", async () => {
      const today = Date.UTC(2026, 11, 18, 12);
      const day = new Date(today).toISOString().slice(0, 10);
      const page = work.addPage("zz Notes");
      const first = work.addBlock(page, "zz first note");
      work.addBlock(page, "zz second note");
      for (let i = 0; i < 3; i++) {
        await expireLeases();
        await runAt(today);
      }
      const read = async () => (await env.DB.prepare("SELECT blocks_today FROM semantic_state WHERE graph_id = ?").bind(WORK_ID).first<{ blocks_today: number }>())?.blocks_today;
      expect(await read()).toBe(2);
      // At the cap, an edit that changes a chunk's text but no row's section still goes through.
      await env.DB.prepare("UPDATE semantic_state SET embeds_day = ?, blocks_today = ? WHERE graph_id = ?").bind(day, DAILY_SECTION_BLOCKS, WORK_ID).run();
      work.edit(first, "zz first note, edited");
      for (let i = 0; i < 3; i++) {
        await expireLeases();
        await runAt(today);
      }
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", error: null });
      expect(await read()).toBe(DAILY_SECTION_BLOCKS);
      // The same while section writes are paused.
      work.edit(first, "zz first note, edited again");
      const embedsBefore = embedder.calls.length;
      for (let i = 0; i < 3; i++) {
        await expireLeases();
        await runAt(today, 10_000, semanticStore(), 0);
      }
      expect(embedder.calls.length).toBe(embedsBefore + 1);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", error: null });
    });

    it("stops at the daily budget with the visible error and status building; yesterday's count is ignored; clears the next day", async () => {
      const today = Date.UTC(2026, 11, 18, 12);
      const day = (at: number) => new Date(at).toISOString().slice(0, 10);
      const first = work.addPage("zz First");
      for (let i = 0; i < 20; i++) work.addBlock(first, longText(i));
      await semanticStore().lease(WORK_ID, 0, 0);
      // Yesterday's chunks do not count against today.
      await env.DB.prepare("UPDATE semantic_state SET embeds_day = ?, embeds_today = 3990 WHERE graph_id = ?")
        .bind(day(today - DAY_MS), WORK_ID)
        .run();
      await runAt(today);
      expect(embedder.calls.map((c) => c.length)).toEqual([20]);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", error: null });
      expect(await semanticStore().embedsToday(day(today))).toBe(20);

      // Today's 3,990 plus a page of 20 chunks is over 4,000.
      await env.DB.prepare("UPDATE semantic_state SET embeds_today = 3990 WHERE graph_id = ?").bind(WORK_ID).run();
      const second = work.addPage("zz Second");
      for (let i = 0; i < 20; i++) work.addBlock(second, longText(100 + i));
      await expireLeases();
      embedder.calls = [];
      await runAt(today);
      expect(embedder.calls).toEqual([]);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({
        status: "building",
        error: "daily embedding budget reached; continues after 00:00 UTC",
      });
      expect(await dirtyRows()).toEqual([{ page_uuid: second, refused: null }]);
      // Every run it blocks keeps the error.
      await expireLeases();
      await runAt(today + 60_000);
      expect((await semanticStore().state(WORK_ID))?.error).toBe("daily embedding budget reached; continues after 00:00 UTC");

      await expireLeases();
      await runAt(today + DAY_MS);
      expect(embedder.calls.map((c) => c.length)).toEqual([20]);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", error: null });
    });

    it("a spent budget does not stop a step that embeds nothing: a page emptied, and a page that only lost its last chunk", async () => {
      const today = Date.UTC(2026, 11, 18, 12);
      const day = new Date(today).toISOString().slice(0, 10);
      const emptied = work.addPage("zz Emptied");
      const only = work.addBlock(emptied, longText(0));
      const shrunk = work.addPage("zz Shrunk");
      work.addBlock(shrunk, longText(1));
      const last = work.addBlock(shrunk, longText(2));
      for (let i = 0; i < 5 && (await semanticStore().state(WORK_ID))?.status !== "ready"; i++) {
        await expireLeases();
        await runAt(today);
      }
      expect((await sectionRows()).map((x) => [x.page_uuid, x.ordinal]).sort()).toEqual([[emptied, 0], [shrunk, 0], [shrunk, 1]].sort());
      const kept = (await sectionRows()).find((x) => x.page_uuid === shrunk && x.ordinal === 0)!;
      // Over the cap (two graphs' steps can each pass the check before the other commits).
      await env.DB.prepare("UPDATE semantic_state SET embeds_day = ?, embeds_today = ? WHERE graph_id = ?")
        .bind(day, DAILY_EMBED_CHUNKS + 1, WORK_ID)
        .run();
      work.remove(only);
      work.remove(last);
      embedder.calls = [];
      await expireLeases();
      await runAt(today);
      expect(embedder.calls).toEqual([]);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", error: null });
      expect(await dirtyRows()).toEqual([]);
      expect(await sectionRows()).toEqual([kept]);
      expect([...index.vectors.keys()]).toEqual([kept.vector_id]);
      expect(await semanticStore().embedsToday(day)).toBe(DAILY_EMBED_CHUNKS + 1);
      await expectExactVectors();
    });

    it("a graph held full, or by the budget, is not rewritten by each run's feed page while nothing changes", async () => {
      const page = work.addPage("zz Work");
      for (let i = 0; i < 3; i++) work.addBlock(page, longText(i));
      await run(1);
      expect((await semanticStore().state(WORK_ID))?.status).toBe("full");
      for (let i = 0; i < 2; i++) {
        await expireLeases();
        const { db, measured } = meteredDb();
        await runIndexer({ env: testEnv(), graphs: graphs(), store: new SemanticStore(db), bindings: bindings(1) });
        expect(measured.filter((m) => /^\s*UPDATE semantic_state SET epoch = \?/.test(m.sql))).toEqual([]);
        expect((await semanticStore().state(WORK_ID))?.status).toBe("full");
      }
    });

    it("caps on sum(vectors) across graphs, sections and retired ids alike; a step that deletes more retired ids than it adds is never capped", async () => {
      await graphs().add({
        alias: "home", graphId: HOME_ID, graphName: "Home", mode: "read", permission: "read", expiresAt: null, token: HOME_TOKEN,
      });
      // home: 2 retired block vectors from before 0010, then built into 1 section; plus 3 retired of another page left.
      const homeRows = await seed0008Era(HOME_ID, [{ title: "zz Home", texts: ["zz h1", "zz h2", "zz h3"] }]);
      expect(await retiredRows(HOME_ID)).toHaveLength(3);
      // work: a page of 5 chunks.
      const page = work.addPage("zz Work");
      for (let i = 0; i < 5; i++) work.addBlock(page, longText(i));
      // home goes first (it sorts first) and only shrinks (3 retired become 1 section); then work's 5
      // new sections on top of home's 1 are over 5.
      const report = await run(5);
      expect(report.graphs.map((g) => [g.alias, g.status])).toEqual([["home", "ready"], ["work", "full"]]);
      expect(await retiredRows(HOME_ID)).toEqual([]);
      expect((await sectionRows(HOME_ID))).toHaveLength(1);
      const state = await semanticStore().state(WORK_ID);
      expect(state?.error).toBe("index is full: 1 of 5 vectors stored and this page adds 5; raise connector.semanticSearch.maxVectors (README 11.11)");
      expect(index.vectors.has(homeRows[0].vectorId)).toBe(false);
      await expectExactVectors();
      // With 3 retired of work's own on a page that becomes 1 section, a cap already exceeded still lets it through.
      await expireLeases();
      await env.DB.exec("DELETE FROM semantic_state WHERE graph_id = '" + WORK_ID + "'");
      await env.DB.exec("DELETE FROM semantic_blocks WHERE graph_id = '" + WORK_ID + "'");
      await env.DB.exec("DELETE FROM semantic_dirty WHERE graph_id = '" + WORK_ID + "'");
      work.blocks.clear();
      work.pages.clear();
      await seed0008Era(WORK_ID, [{ title: "zz Shrinks", texts: ["zz w1", "zz w2", "zz w3"] }]);
      expect(await semanticStore().vectorTotal()).toBe(1 + 3);
      await expireLeases();
      const shrink = await run(1);
      expect(shrink.graphs.find((g) => g.alias === "work")?.status).toBe("ready");
      expect(await semanticStore().vectorTotal()).toBe(2);
      await expectExactVectors();
    });
  });

  // Review round 1 (lane review of b272911): the budget's carry-over, a refusal inside a capped step,
  // a moved block's section id, membership changes that leave a chunk's text alone, and refusals
  // that an edit can't lift.
  describe("review round 1", () => {
    /** The state, for status and error. */
    const stateOf = async () => (await semanticStore().state(WORK_ID)) ?? { status: null, error: null, t: null, cursor: null };

    it("a feed page that commits while the daily budget holds the graph keeps the budget's error when the next page is rate-limited", async () => {
      const today = Date.UTC(2026, 11, 18, 12);
      const day = new Date(today).toISOString().slice(0, 10);
      const first = work.addPage("zz First");
      work.addBlock(first, "zz first note");
      for (let i = 0; i < 5 && (await stateOf()).status !== "ready"; i++) {
        await expireLeases();
        await runAt(today);
      }
      expect((await stateOf()).status).toBe("ready");
      // The day's chunks are spent; the next page that needs an embedding sets the budget's error.
      await env.DB.prepare("UPDATE semantic_state SET embeds_day = ?, embeds_today = ? WHERE graph_id = ?")
        .bind(day, DAILY_EMBED_CHUNKS, WORK_ID)
        .run();
      const second = work.addPage("zz Second");
      work.addBlock(second, "zz second note");
      await expireLeases();
      await runAt(today);
      expect(await stateOf()).toMatchObject({ status: "building", error: DAILY_BUDGET_ERROR });

      // More than one feed page of changes: the first commits, the second answers 429, so the section
      // step (which would set the error again) does not run.
      const third = work.addPage("zz Third");
      for (let i = 0; i < PAGE_SIZE + 10; i++) work.addBlock(third, `zz third ${i}`);
      const sync = fakeSync([work, home]);
      let feeds = 0;
      const flaky = {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(new Request(input, init).url);
          if (url.pathname.endsWith("/block-changes") && ++feeds === 2) return Response.json({ error: "slow down" }, { status: 429 });
          return sync.fetch(input, init);
        },
      } as unknown as Fetcher;
      await expireLeases();
      const report = await runIndexer({ env: testEnv({ SYNC: flaky }), graphs: graphs(), store: semanticStore(), bindings: bindings(), now: () => today });
      expect(feeds).toBe(2);
      expect(report.graphs.find((g) => g.alias === "work")?.status).toBe("rate-limited");
      expect(await dirtyRows()).toEqual([second, third].sort().map((page_uuid) => ({ page_uuid, refused: null })));
      expect(await stateOf()).toMatchObject({ status: "building", error: DAILY_BUDGET_ERROR });
    });

    it("a refused page's deleted section leaves the step's running total, so a later page in the same step fits the cap", async () => {
      const grown = work.addPage("zz Grown");
      work.addBlock(grown, "zz grown note");
      const later = work.addPage("zz Later");
      work.addBlock(later, longText(0));
      await drain();
      expect(await semanticStore().vectorTotal()).toBe(2);
      // Freeze the section step while the feed gives Later two more chunks and takes Grown past the
      // limit (Later's blocks first, so every frozen step holds an embedding and commits nothing).
      embedder.failWith = new Error("frozen");
      work.addBlock(later, longText(1));
      work.addBlock(later, longText(2));
      for (let i = 0; i < SECTION_PAGE_ROWS; i++) work.addBlock(grown, `zz ${i}`);
      for (let i = 0; i < 60; i++) {
        await expireLeases();
        await run();
        const s = await stateOf();
        if (s.t === work.t && s.cursor === null) break;
      }
      expect((await stateOf()).t).toBe(work.t);
      expect(await semanticStore().vectorTotal()).toBe(2);
      embedder.failWith = null;
      embedder.calls = [];
      await expireLeases();
      // One step: Grown (it sorts first) is refused and its 1 section deleted; Later then adds 2 to the
      // 1 left, which is the cap of 3.
      const report = await run(3);
      expect(report.graphs.find((g) => g.alias === "work")).toMatchObject({ status: "ready", refused: 1, sections: 1 });
      expect(await dirtyRows()).toEqual([{ page_uuid: grown, refused: "page has more than 3,000 indexed blocks; the limit is 3,000" }]);
      expect((await sectionRows()).map((x) => x.page_uuid)).toEqual([later, later, later]);
      expect(await semanticStore().vectorTotal()).toBe(3);
      expect((await stateOf()).error).toBeNull();
      await expectExactVectors();
      // Thousands of rows through real D1: about 2 s on CI, and over the default 5 s on a busy runner.
    }, 30_000);

    it("a block moved to a page that is not rebuilt (refused) loses its old page's section id, so deleting it later deletes no section of the page it left", async () => {
      const homePage = work.addPage("zz Home");
      const keep = work.addBlock(homePage, "zz keep quantum");
      const moving = work.addBlock(homePage, "zz moving note");
      const control = work.addPage("zz Control");
      work.addBlock(control, "zz control note");
      const big = work.addPage("zz Big");
      for (let i = 0; i < SECTION_PAGE_ROWS; i++) work.addBlock(big, `zz ${i}`);
      await drain(WORK_ID, 80);
      expect(await sectionOf(moving)).toBe(await sectionOf(keep));

      await expireLeases();
      work.move(moving, { pageId: big });
      await drain();
      expect(await sectionOf(moving)).toBeNull();
      const homeSection = await sectionOf(keep);
      expect(homeSection).not.toBeNull();
      expect(await dirtyRows()).toEqual([{ page_uuid: big, refused: "page has more than 3,000 indexed blocks; the limit is 3,000" }]);

      await expireLeases();
      work.remove(moving);
      await drain();
      expect(await sectionOf(keep)).toBe(homeSection);
      expect(index.vectors.has(homeSection!)).toBe(true);
      expect((await sectionRows()).filter((x) => x.page_uuid === homePage).map((x) => x.vector_id)).toEqual([homeSection]);
      await expectExactVectors();
    });

    it("a top-level block with the same text as one already on the page joins its section without an embedding: added, moved in, moved out, and swapped", async () => {
      const log = work.addPage("zz Log");
      const first = work.addBlock(log, "zz Notes");
      const child = work.addBlock(log, "zz alpha beta gamma", { parent: first });
      const elsewhere = work.addPage("zz Elsewhere");
      work.addBlock(elsewhere, "zz elsewhere note");
      const visitor = work.addBlock(elsewhere, "zz Notes");
      await drain();
      const section = (await sectionOf(first))!;
      expect(section).not.toBeNull();
      expect(await sectionOf(child)).toBe(section);
      const membersOf = async () => (await sectionRows()).find((x) => x.vector_id === section)!;
      expect(await membersOf()).toMatchObject({ members: 2, words: 6 });

      // Added: the chunk's text is unchanged ("## zz Notes" once), so nothing is embedded for Log.
      await expireLeases();
      embedder.calls = [];
      const second = work.addBlock(log, "zz Notes", { tags: ["project"] });
      await drain();
      expect(embedder.calls).toEqual([]);
      expect(await sectionOf(second)).toBe(section);
      expect(await membersOf()).toMatchObject({ members: 3, words: 8 });
      expect((await semanticStore().blocksFor(WORK_ID, [section], [])).map((b) => b.uuid).sort()).toEqual([first, child, second].sort());

      // Moved in from another page: only the page it left is embedded.
      await expireLeases();
      embedder.calls = [];
      work.move(visitor, { pageId: log });
      await drain();
      expect(embedder.embeddedTexts).not.toContain(sectionTexts("zz Log", [{ uuid: first, breadcrumb: [], text: "zz Notes" }])[0]);
      expect(embedder.calls.flat().every((t) => t.startsWith("zz Elsewhere"))).toBe(true);
      expect(await sectionOf(visitor)).toBe(section);
      expect(await membersOf()).toMatchObject({ members: 4, words: 10 });

      // Moved out again: the members count follows. The feed step deleted the section the leaver was
      // in (review round 3: it could turn private before Log is rebuilt), so Log's one chunk is embedded
      // again under the same id, with the same text.
      await expireLeases();
      embedder.calls = [];
      work.move(second, { pageId: elsewhere });
      await drain();
      expect(embedder.calls.flat().filter((t) => !t.startsWith("zz Elsewhere"))).toHaveLength(1);
      expect(embedder.calls.flat().every((t) => t.startsWith("zz Elsewhere") || t.startsWith("zz Log"))).toBe(true);
      expect(await membersOf()).toMatchObject({ members: 3, words: 8 });
      expect(await sectionOf(second)).not.toBe(section);

      // Swapped in one feed page (one leaves as another joins): the count is unchanged, the joiner's
      // section id is written.
      await expireLeases();
      embedder.calls = [];
      work.move(visitor, { pageId: elsewhere });
      work.move(second, { pageId: log });
      await drain();
      expect(embedder.calls.flat().filter((t) => !t.startsWith("zz Elsewhere"))).toHaveLength(1);
      expect(await sectionOf(second)).toBe(section);
      expect(await sectionOf(visitor)).not.toBe(section);
      expect(await membersOf()).toMatchObject({ members: 3, words: 8 });
      await expectExactVectors();
    });

    it(`a page far over the limit is refused after reading at most ${SECTION_PAGE_ROWS + 1} of its rows`, async () => {
      const big = work.addPage("zz Huge");
      for (let i = 0; i < SECTION_PAGE_ROWS + 200; i++) work.addBlock(big, `zz ${i}`);
      const pageReads: number[] = [];
      for (let i = 0; i < 80 && (await semanticStore().state(WORK_ID))?.status !== "ready"; i++) {
        const { db, measured } = meteredDb();
        await runIndexer({ env: testEnv(), graphs: graphs(), store: new SemanticStore(db), bindings: bindings() });
        await expireLeases();
        pageReads.push(...measured.filter((m) => /FROM semantic_blocks WHERE graph_id = \? AND page_uuid = \?/.test(m.sql)).map((m) => m.rowsRead));
      }
      expect(pageReads).toHaveLength(1);
      // The rows up to the limit plus one, and the statement's own row: not the page's 3,200.
      expect(pageReads[0]).toBeLessThanOrEqual(SECTION_PAGE_ROWS + 2);
      expect(await dirtyRows()).toEqual([{ page_uuid: big, refused: "page has more than 3,000 indexed blocks; the limit is 3,000" }]);
    });

    it("an edit or an added block on a refused page keeps it refused without re-reading its rows; a block leaving it (moved away, made private) re-reads it", async () => {
      const big = work.addPage("zz Big");
      const blocks = Array.from({ length: SECTION_PAGE_ROWS + 1 }, (_, i) => work.addBlock(big, `zz ${i}`));
      await drain(WORK_ID, 80);
      const refusedRow = [{ page_uuid: big, refused: "page has more than 3,000 indexed blocks; the limit is 3,000" }];
      expect(await dirtyRows()).toEqual(refusedRow);

      await expireLeases();
      work.edit(blocks[5], "zz edited");
      const added = work.addBlock(big, "zz added");
      const { db, measured } = meteredDb();
      await runIndexer({ env: testEnv(), graphs: graphs(), store: new SemanticStore(db), bindings: bindings() });
      expect(measured.filter((m) => /FROM semantic_blocks WHERE graph_id = \? AND page_uuid = \?/.test(m.sql))).toEqual([]);
      expect(await dirtyRows()).toEqual(refusedRow);
      expect((await stateOf()).status).toBe("ready");
      expect((await rows()).some((r) => r.block_uuid === added)).toBe(true);

      // Two blocks moved away: 3,002 rows become 3,000, and the page is sectioned.
      const other = work.addPage("zz Other");
      await expireLeases();
      work.move(blocks[0], { pageId: other });
      work.move(blocks[1], { pageId: other });
      await drain(WORK_ID, 80);
      expect(await dirtyRows()).toEqual([]);
      expect((await sectionRows()).filter((x) => x.page_uuid === big).length).toBeGreaterThan(0);

      // One added (refused again at 3,001), then one made private: 3,000 again, sectioned. (A removed
      // block is the limits test's case.)
      await expireLeases();
      work.addBlock(big, "zz one more");
      await drain(WORK_ID, 80);
      expect(await dirtyRows()).toEqual(refusedRow);
      await expireLeases();
      work.tagBlock(blocks[2], "Private");
      await drain(WORK_ID, 80);
      expect(await dirtyRows()).toEqual([]);
      expect((await sectionRows()).filter((x) => x.page_uuid === big).length).toBeGreaterThan(0);
      await expectExactVectors();
    });
  });

  // Review round 3: a page over the cap must not hold back the pages behind it, a moved block's old
  // section must leave Vectorize before the block can turn private, and a refused page loses every
  // retired vector, not only those among the rows read.
  describe("review round 3", () => {
    it("a growing page that sorts before the pages holding retired vectors at the cap does not stop them: the rebuild drains to ready", async () => {
      await seed0008Era(
        WORK_ID,
        Array.from({ length: 5 }, (_, p) => ({ title: `zz Era ${p}`, texts: [0, 1, 2].map((i) => `zz era ${p} block ${i}`) })),
      );
      expect(await retiredRows()).toHaveLength(15);
      // Created after migration 0010: no retired rows, so its section is pure growth, and it sorts first.
      const fresh = work.addPage("aa New page", [], "00000000-0000-0000-0000-000000000000");
      work.addBlock(fresh, "zz new one");
      work.addBlock(fresh, "zz new two");
      for (let i = 0; i < 6 && (await semanticStore().state(WORK_ID))?.status !== "ready"; i++) {
        await expireLeases();
        await run(15);
      }
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", error: null });
      expect(await retiredRows()).toEqual([]);
      expect(await dirtyRows()).toEqual([]);
      expect((await sectionRows()).map((s) => s.page_uuid)).toContain(fresh);
      await expectExactVectors();
    });

    it("at the cap in steady state, a page that drops chunks is taken past two growing pages that sort first, which then fit; the error names the first", async () => {
      const grows = work.addPage("aa Grows", [], "00000000-0000-0000-0000-000000000001");
      work.addBlock(grows, longText(0));
      const growsToo = work.addPage("ab Grows too", [], "00000000-0000-0000-0000-000000000002");
      work.addBlock(growsToo, longText(1));
      const shrinks = work.addPage("zz Shrinks", [], "ffffffff-0000-4000-8000-000000000001");
      const packed = [longText(2), longText(3), longText(4), longText(5)].map((t) => work.addBlock(shrinks, t));
      await drain();
      expect(await semanticStore().vectorTotal()).toBe(6);
      await expireLeases();
      work.addBlock(grows, longText(6));
      work.addBlock(grows, longText(7));
      work.addBlock(growsToo, longText(8));
      // Shortened, its four blocks pack into one chunk: three ordinals dropped and no row deleted (a
      // deleted row's section would leave in the feed step, before the cap check).
      packed.forEach((uuid, i) => work.edit(uuid, `zz short ${i}`));
      await run(6);
      // Both growing pages wait (6 + 2 and 6 + 1 are over 6); the shrinking one is taken, and the graph
      // reads full, with the first skipped page's error, while a skipped page is still dirty.
      expect((await sectionRows()).filter((s) => s.page_uuid === shrinks)).toHaveLength(1);
      expect(await dirtyRows()).toEqual([grows, growsToo].map((page_uuid) => ({ page_uuid, refused: null })));
      expect(await semanticStore().state(WORK_ID)).toMatchObject({
        status: "full",
        error: "index is full: 6 of 6 vectors stored and this page adds 2; raise connector.semanticSearch.maxVectors (README 11.11)",
      });
      await expireLeases();
      await run(6);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "ready", error: null });
      expect((await sectionRows()).filter((s) => s.page_uuid === grows)).toHaveLength(3);
      expect(await semanticStore().vectorTotal()).toBe(6);
      await expectExactVectors();
    });

    it.each([
      ["the daily budget spent", "budget"],
      ["every embedding failing", "frozen"],
    ])("a block moved to another page and then tagged Private, its old page not yet rebuilt (%s): the old section leaves Vectorize", async (_label, how) => {
      const alpha = work.addPage("zz Alpha");
      const secret = work.addBlock(alpha, "zz secret salary figures");
      const note = work.addBlock(alpha, "zz keep note");
      const beta = work.addPage("zz Beta");
      work.addBlock(beta, "zz beta note");
      await drain();
      const oldSection = (await sectionOf(secret))!;
      expect(await sectionOf(note)).toBe(oldSection);
      expect(index.vectors.has(oldSection)).toBe(true);
      if (how === "budget") {
        const day = new Date().toISOString().slice(0, 10);
        await env.DB.prepare("UPDATE semantic_state SET embeds_day = ?, embeds_today = ? WHERE graph_id = ?")
          .bind(day, DAILY_EMBED_CHUNKS, WORK_ID)
          .run();
      } else {
        embedder.failWith = new Error("frozen");
      }
      await expireLeases();
      work.move(secret, { pageId: beta });
      await run();
      await expireLeases();
      work.tagBlock(secret, "Private");
      await run();
      expect((await rows()).map((r) => r.block_uuid)).not.toContain(secret);
      expect(index.vectors.has(oldSection)).toBe(false);
      expect((await sectionRows()).map((s) => s.vector_id)).not.toContain(oldSection);
      embedder.failWith = null;
      await expectExactVectors();
    });

    it("a refused page with more than 3,001 rows from before migration 0010 loses every retired vector, and no hit comes from it", async () => {
      const seeded = await seed0008Era(WORK_ID, [
        { title: "zz Era Huge", texts: Array.from({ length: SECTION_PAGE_ROWS + 20 }, (_, i) => `zz era ${i}`) },
        { title: "zz Era Small", texts: ["zz control note"] },
      ]);
      const huge = seeded[0].pageId;
      // Created after migration 0010, after the refused page in page order: its one section fits only
      // when the step counts every retired vector the refusal deletes.
      const fresh = work.addPage("zz Fresh", [], "ffffffff-0000-4000-8000-000000000002");
      work.addBlock(fresh, "zz fresh note");
      const statuses: string[] = [];
      for (let i = 0; i < 80 && statuses.at(-1) !== "ready"; i++) {
        await run(20);
        await expireLeases();
        statuses.push((await semanticStore().state(WORK_ID))!.status);
      }
      expect(statuses).not.toContain("full");
      expect(statuses.at(-1)).toBe("ready");
      expect(await dirtyRows()).toEqual([{ page_uuid: huge, refused: "page has more than 3,000 indexed blocks; the limit is 3,000" }]);
      expect(await retiredRows()).toEqual([]);
      expect(seeded.filter((s) => index.vectors.has(s.vectorId))).toEqual([]);
      expect(await semanticStore().vectorTotal()).toBe(2);
      const body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "zz era 3015" })).text);
      // The keyword leg still finds its text (the sync server's search); meaning finds none of it.
      const hugeUuids = new Set(seeded.filter((s) => s.pageId === huge).map((s) => s.uuid));
      const fromHuge = (body.results ?? []).filter((r: { uuid: string }) => hugeUuids.has(r.uuid));
      expect(fromHuge.filter((r: { "found-by": string[] }) => r["found-by"].includes("semantic"))).toEqual([]);
      await expectExactVectors();
    });
  });

  describe("ready only when no unrefused page is dirty, on every path", () => {
    it("a feed page that ends the listing with pages dirty leaves building (the section step crashing after it)", async () => {
      const page = work.addPage("zz Alpha");
      work.addBlock(page, "zz one");
      const failing = meteredDb(/FROM semantic_sections WHERE graph_id = \? AND page_uuid/);
      await expect(runAt(Date.now(), 10_000, new SemanticStore(failing.db))).rejects.toThrow(/D1 failed/);
      const state = await semanticStore().state(WORK_ID);
      expect(state).toMatchObject({ cursor: null, status: "building" });
      expect(state?.t).not.toBeNull();
      expect(await dirtyRows()).toHaveLength(1);
    });

    it("a feed page with nothing changed leaves building while a page is dirty", async () => {
      const page = work.addPage("zz Alpha");
      const one = work.addBlock(page, "zz one");
      await drain();
      await expireLeases();
      work.edit(one, "zz one edited");
      const failing = () => new SemanticStore(meteredDb(/FROM semantic_sections WHERE graph_id = \? AND page_uuid/).db);
      await expect(runAt(Date.now(), 10_000, failing())).rejects.toThrow(/D1 failed/);
      expect((await semanticStore().state(WORK_ID))?.status).toBe("building");
      // A run whose feed page has nothing new still leaves building.
      await expireLeases();
      await expect(runAt(Date.now(), 10_000, failing())).rejects.toThrow(/D1 failed/);
      expect((await semanticStore().state(WORK_ID))?.status).toBe("building");
      await expireLeases();
      await drain();
    });

    it("the section step's finish leaves building while more dirty pages wait than it takes, then ready", async () => {
      for (let p = 0; p < 11; p++) work.addBlock(work.addPage(`zz Page ${String(p).padStart(2, "0")}`), `zz note ${p}`);
      await run();
      expect((await dirtyRows()).length).toBe(1);
      expect((await semanticStore().state(WORK_ID))?.status).toBe("building");
      await expireLeases();
      await run();
      expect((await semanticStore().state(WORK_ID))?.status).toBe("ready");
    });
  });

  describe("rebuild from 0008-era data", () => {
    it("search resolves retired ids mid-drain and section ids after; the retired table empties and every old id is deleted", async () => {
      const titles = Array.from({ length: 11 }, (_, p) => `zz Era ${String(p).padStart(2, "0")}`);
      const seeded = await seed0008Era(WORK_ID, titles.map((title, p) => ({ title, texts: [`zz era block ${p} pricing`, `zz era other ${p}`] })));
      await env.DB.prepare(
        "UPDATE semantic_state SET epoch = NULL, t = NULL, pending_t = NULL, cursor = NULL, last_uuid = NULL, status = 'building', error = NULL",
      ).run();
      const deleted: string[] = [];
      const originalDelete = index.deleteByIds.bind(index);
      index.deleteByIds = async (ids: string[]) => (deleted.push(...ids), originalDelete(ids));

      // Before any run: every vector is retired and still answers.
      const q = "block 10 pricing";
      let body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q })).text);
      expect(body.results[0]).toMatchObject({ uuid: seeded[20].uuid, "semantic-rank": 1 });

      // One run: the listing ends and 10 of the 11 pages are built; page 10 is still retired.
      await run();
      expect(await dirtyRows()).toEqual([{ page_uuid: seeded[20].pageId, refused: null }]);
      expect(await retiredRows()).toEqual([seeded[20].vectorId, seeded[21].vectorId].sort());
      body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q, limit: 50 })).text);
      const uuids = body.results.map((r: { uuid: string }) => r.uuid);
      expect(uuids[0]).toBe(seeded[20].uuid); // through its retired id
      expect(new Set(uuids).size).toBe(uuids.length);
      // Page 0's section, re-ranked (the title search for the phrase finds only block 10): block 0 is a
      // hit; the other member shares no word with the query (similarity 0), so it is left out.
      expect(body.results.find((r: { uuid: string }) => r.uuid === seeded[0].uuid)?.similarity).not.toBeNull();
      expect(uuids).not.toContain(seeded[1].uuid);

      // A split write (possible only if the page step's two writes were split): block 0 is both
      // retired and in a live section. It is returned once, through the section.
      await env.DB.prepare("INSERT INTO semantic_retired_vectors (vector_id, graph_id) VALUES (?, ?)").bind(seeded[0].vectorId, WORK_ID).run();
      await index.upsert([{ id: seeded[0].vectorId, values: fakeEmbed("zz Era 00 > zz era block 0 pricing era block 10"), namespace: WORK_ID }]);
      body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q, limit: 50 })).text);
      const zero = body.results.filter((r: { uuid: string }) => r.uuid === seeded[0].uuid);
      expect(zero).toHaveLength(1);
      // Through the section: at its own block document's similarity (the section is re-ranked), not the
      // retired vector's, which resolves nothing while the block is in a section.
      const viaRetired = (await index.query(fakeEmbed(q), { topK: 50, namespace: WORK_ID })).matches.find((m) => m.id === seeded[0].vectorId)!;
      const qv = fakeEmbed(q);
      const own = fakeEmbed(documentText({ pageTitle: "zz Era 00", breadcrumb: [], text: "zz era block 0 pricing" })).reduce((n, x, i) => n + x * qv[i], 0);
      expect(viaRetired.score.toFixed(3)).not.toBe(own.toFixed(3));
      expect(zero[0].similarity).toBe(Number(own.toFixed(3)));
      await env.DB.prepare("DELETE FROM semantic_retired_vectors WHERE vector_id = ?").bind(seeded[0].vectorId).run();
      await index.deleteByIds([seeded[0].vectorId]);

      await expireLeases();
      await drain();
      expect(await retiredRows()).toEqual([]);
      for (const s of seeded) {
        expect(deleted).toContain(s.vectorId);
        expect(index.vectors.has(s.vectorId)).toBe(false);
      }
      const state = await env.DB.prepare("SELECT vectors FROM semantic_state WHERE graph_id = ?").bind(WORK_ID).first<{ vectors: number }>();
      expect(state?.vectors).toBe((await sectionRows()).length);
      expect(index.vectors.size).toBe(11);
      await expectExactVectors();
    });
    it("with a tag, a retired block id is a hit only while its block carries the tag, as a section member is", async () => {
      const [plain, tagged] = await seed0008Era(WORK_ID, [
        { title: "zz Era Plain", texts: ["zz quarterly pricing review"] },
        { title: "zz Era Ops", texts: ["zz quarterly pricing runbook"], tags: ["ops"] },
      ]);
      const q = "quarterly pricing";
      const all = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q })).text);
      const semantic = (body: { results: { uuid: string; "found-by": string[] }[] }) =>
        body.results.filter((r) => r["found-by"].includes("semantic")).map((r) => r.uuid).sort();
      expect(semantic(all)).toEqual([plain.uuid, tagged.uuid].sort());
      const filtered = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q, tag: "ops" })).text);
      expect(filtered.results.map((r: { uuid: string }) => r.uuid)).toEqual([tagged.uuid]);
      expect(semantic(filtered)).toEqual([tagged.uuid]);
    });

    it("a block found twice by the semantic leg (Vectorize answering an id twice) is one hit, at its best similarity", async () => {
      const page = work.addPage("zz Atlas");
      const hiring = work.addBlock(page, "zz Interviewing two backend engineers");
      const retired = await seed0008Era(WORK_ID, [{ title: "zz Era Hiring", texts: ["zz hiring backend engineers"] }]);
      await drain();
      const query = index.query.bind(index);
      index.query = async (vector: number[], opts: { topK: number; namespace: string }) => {
        const answer = await query(vector, opts);
        // Each id answered twice, the copy just below the original, so a kept copy would push every later hit down a rank.
        return { ...answer, matches: answer.matches.flatMap((m) => [m, { ...m, score: m.score - 1e-9 }]) };
      };
      const q = "hiring backend engineers";
      const body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q })).text);
      const uuids = body.results.map((r: { uuid: string }) => r.uuid);
      expect(uuids).toContain(hiring);
      expect(uuids).toContain(retired[0].uuid);
      expect(new Set(uuids).size).toBe(uuids.length);
      index.query = query;
      const once = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q })).text);
      const view = (b: { results: { uuid: string; similarity: number | null; "semantic-rank": number | null }[] }) =>
        b.results.map((r) => [r.uuid, r.similarity, r["semantic-rank"]]);
      expect(view(body)).toEqual(view(once));
    });
  });

  it("orphans: a disconnected graph's section and retired ids are deleted from Vectorize, then its rows, dirty rows and state", async () => {
    const seeded = await seed0008Era(WORK_ID, [{ title: "zz Era", texts: ["zz era one", "zz era two"] }]);
    await env.DB.prepare("UPDATE semantic_state SET epoch = NULL, t = NULL, cursor = NULL, status = 'building'").run();
    const page = work.addPage("zz Fresh");
    const fresh = work.addBlock(page, "zz fresh one");
    await drain();
    const sections = (await sectionRows()).map((s) => s.vector_id);
    expect(sections.length).toBeGreaterThan(0);
    // Leave a dirty row and a retired row behind, as a graph disconnected mid-rebuild would.
    await expireLeases();
    work.edit(fresh, "zz fresh edited");
    embedder.failWith = new Error("frozen");
    await run();
    await env.DB.prepare("INSERT INTO semantic_retired_vectors (vector_id, graph_id) VALUES (?, ?)").bind(seeded[0].vectorId, WORK_ID).run();
    await index.upsert([{ id: seeded[0].vectorId, values: fakeEmbed("zz era one"), namespace: WORK_ID }]);
    expect(await dirtyRows()).toHaveLength(1);
    embedder.failWith = null;

    await graphs().remove("work");
    await expireLeases();
    const report = await run();
    expect(report.orphansDeleted).toBe(sections.length + 1);
    expect(index.vectors.size).toBe(0);
    expect(await rows()).toEqual([]);
    expect(await dirtyRows()).toEqual([]);
    expect(await sectionRows()).toEqual([]);
    expect(await retiredRows()).toEqual([]);
    await run();
    expect(await semanticStore().state(WORK_ID)).toBeNull();
  });

  describe("reconnecting a graph while its orphans are being deleted", () => {
    const addWork = () =>
      graphs().add({
        alias: "work", graphId: WORK_ID, graphName: "Work", mode: "write", permission: "both", expiresAt: null, token: WORK_TOKEN,
      });

    /** Once ready again: every live block has a row, every vector is a section row, no retired row is left. */
    async function expectRebuilt(live: string[]): Promise<void> {
      expect((await rows()).map((r) => r.block_uuid)).toEqual([...live].sort());
      expect(await retiredRows()).toEqual([]);
      expect(await dirtyRows()).toEqual([]);
      const sections = (await sectionRows()).map((s) => s.vector_id).sort();
      expect([...index.vectors.keys()].sort()).toEqual(sections);
      await expectExactVectors();
      const state = await semanticStore().state(WORK_ID);
      expect(state).toMatchObject({ status: "ready", error: null, t: work.t });
    }

    it("after a failed Vectorize delete in the orphan run, the graph is listed in full again: every block is back", async () => {
      const page = work.addPage("zz Reconnect");
      const ids = [work.addBlock(page, "zz one"), work.addBlock(page, "zz two"), work.addBlock(page, "zz three")];
      await drain();
      await graphs().remove("work");
      const original = index.deleteByIds.bind(index);
      index.deleteByIds = async () => {
        index.deleteByIds = original;
        throw new Error("vectorize down");
      };
      await expireLeases();
      await expect(run()).rejects.toThrow(/Vectorize delete of \d+ ids failed: vectorize down/);
      await addWork();
      await expireLeases();
      await drain();
      await expectRebuilt(ids);
    });

    it("within the orphan window (more vectors than one orphan run deletes), no block row is lost and no vector is stranded", async () => {
      const alpha = work.addPage("zz Alpha");
      const a = work.addBlock(alpha, "zz alpha one");
      const beta = work.addPage("zz Beta");
      const b1 = work.addBlock(beta, "zz beta one");
      const b2 = work.addBlock(beta, "zz beta two");
      const gamma = work.addPage("zz Gamma");
      work.addBlock(gamma, "zz gamma one");
      await drain();
      // Retired block vectors past ORPHAN_BATCH, as the rebuild after migration 0010 leaves them.
      const retired = Array.from({ length: ORPHAN_BATCH + 100 }, (_, i) => `retired-${String(i).padStart(4, "0")}`);
      for (let i = 0; i < retired.length; i += 50) {
        const slice = retired.slice(i, i + 50);
        await env.DB.prepare("INSERT INTO semantic_retired_vectors (vector_id, graph_id) SELECT value, ? FROM json_each(?)")
          .bind(WORK_ID, JSON.stringify(slice))
          .run();
        await index.upsert(slice.map((id) => ({ id, values: fakeEmbed(id), namespace: WORK_ID })));
      }

      await graphs().remove("work");
      await expireLeases();
      const first = await run();
      expect(first.orphansDeleted).toBe(ORPHAN_BATCH);
      // A page deleted while the graph was disconnected: its section must not be left behind.
      for (const uuid of [...work.blocks.values()].filter((x) => x.pageId === gamma).map((x) => x.uuid)) work.remove(uuid);
      await addWork();
      await expireLeases();
      // Connected again with vectors left: the indexer leaves the marked graph alone while the orphan
      // step deletes the rest, then lists it in full.
      const requests = work.feedRequests.length;
      const second = await run();
      expect(second.orphansDeleted).toBe(retired.length - ORPHAN_BATCH + 3);
      expect(second.graphs).toEqual([{ alias: "work", status: "building", pages: 0, embedded: 0, deleted: 0, sections: 0, refused: 0 }]);
      expect(work.feedRequests).toHaveLength(requests);
      expect(await semanticStore().state(WORK_ID)).toMatchObject({ status: "building", error: ORPHANED_ERROR, t: null });
      await expireLeases();
      await drain();
      await expectRebuilt([a, b1, b2]);
    });
  });

  describe("mapping a section hit to one block", () => {
    function member(uuid: string, text: string, breadcrumb: string[] = [], tags: string[] = []): StoredBlock {
      return {
        vectorId: `v-${uuid}`, graphId: WORK_ID, uuid, pageId: "p", pageTitle: "zz P", breadcrumb, text, tags, hash: "h",
        sectionVectorId: "s", retired: false,
      } as StoredBlock;
    }
    const Q = "pricing decision for the starter tier";
    const pick = (members: StoredBlock[], tag?: string) => {
      const forward = pickMember(Q, members, tag)?.uuid;
      // The same members in reversed and rotated order pick the same block.
      expect(pickMember(Q, [...members].reverse(), tag)?.uuid).toBe(forward);
      expect(pickMember(Q, [...members.slice(1), members[0]], tag)?.uuid).toBe(forward);
      return forward;
    };

    it("pickMember: most query words in its text, even when deeper, and before words in the breadcrumb", () => {
      expect(pick([member("a", "zz pricing"), member("b", "zz pricing decision starter", ["zz x", "zz y"])])).toBe("b");
      expect(pick([member("a", "zz pricing decision"), member("b", "zz pricing", ["zz starter tier decision"])])).toBe("a");
    });

    it("pickMember: equal text words, then more query words in its breadcrumb, even when deeper", () => {
      expect(pick([member("a", "zz pricing one"), member("b", "zz pricing two", ["zz starter tier"])])).toBe("b");
    });

    it("pickMember: equal words, the shallowest, even when shorter", () => {
      expect(pick([member("a", "zz pricing long long long", ["zz x", "zz y"]), member("b", "zz pricing", ["zz x"])])).toBe("b");
    });

    it("pickMember: equal words and depth, the longest text; then the smallest uuid", () => {
      expect(pick([member("a", "zz pricing"), member("b", "zz pricing longer")])).toBe("b");
      expect(pick([member("b", "zz pricing"), member("a", "zz pricing")])).toBe("a");
    });

    it("pickMember: with a tag only a member carrying it, and none without one", () => {
      expect(pick([member("a", "zz pricing decision starter"), member("b", "zz other", [], ["ops"])], "ops")).toBe("b");
      expect(pick([member("a", "zz pricing decision starter"), member("b", "zz other")], "ops")).toBeUndefined();
      expect(pickMember(Q, [], undefined)).toBeUndefined();
    });

    // Every kind of id that reaches blocksFor, through the real store on real D1 (spec 3.5).
    it("blocksFor resolves a section id to its members, a still-retired block id with no section to its row, and a keyword uuid; nothing else", async () => {
      const [r1, r2] = await seed0008Era(WORK_ID, [{ title: "zz Era", texts: ["zz era one", "zz era two"] }]);
      const store = semanticStore();
      const state = (await store.state(WORK_ID))!;
      const doc = (uuid: string, pageId: string, text: string) => toDocument(WORK_ID, { uuid, pageId, pageTitle: "zz New", breadcrumb: [], text, tags: [] });
      const n1 = await doc("00000000-0000-4000-a000-000000000001", "zz-page-new", "zz new one");
      const n2 = await doc("00000000-0000-4000-a000-000000000002", "zz-page-new", "zz new two");
      const kw = await doc("00000000-0000-4000-a000-000000000003", "zz-page-kw", "zz keyword only");
      await store.commit({ upserts: [n1, n2, kw], deleteVectorIds: [], state });
      await store.commitSections({
        graphId: WORK_ID, pageUuid: "zz-page-new", upserts: [{ vectorId: "zz-section", ordinal: 0, hash: "h", members: 2, words: 6 }],
        deleteSectionIds: [], members: [{ sectionVectorId: "zz-section", uuids: [n1.uuid, n2.uuid] }], deleteRetiredIds: [], day: "2026-12-18", embedded: 1,
      });
      // r2 is retired and also in a section (a split write): its retired id resolves nothing.
      await store.commitSections({
        graphId: WORK_ID, pageUuid: r2.pageId, upserts: [{ vectorId: "zz-split", ordinal: 0, hash: "h", members: 1, words: 3 }],
        deleteSectionIds: [], members: [{ sectionVectorId: "zz-split", uuids: [r2.uuid] }], deleteRetiredIds: [], day: "2026-12-18", embedded: 0,
      });
      const ids = (rows: StoredBlock[]) => rows.map((r) => [r.uuid, r.sectionVectorId, r.retired]).sort();
      expect(ids(await store.blocksFor(WORK_ID, ["zz-section"], []))).toEqual([[n1.uuid, "zz-section", false], [n2.uuid, "zz-section", false]].sort());
      expect(ids(await store.blocksFor(WORK_ID, [r1.vectorId], []))).toEqual([[r1.uuid, null, true]]);
      expect(ids(await store.blocksFor(WORK_ID, [], [kw.uuid]))).toEqual([[kw.uuid, null, false]]);
      // A block id that is not retired (no vector is written under it since 0010), a retired id whose
      // block is in a section, a stale section id, and another graph's: nothing.
      expect(await store.blocksFor(WORK_ID, [n1.vectorId, kw.vectorId], [])).toEqual([]);
      expect(await store.blocksFor(WORK_ID, [r2.vectorId], [])).toEqual([]);
      expect(await store.blocksFor(WORK_ID, ["zz-stale-section"], [])).toEqual([]);
      expect(await store.blocksFor(HOME_ID, ["zz-section", r1.vectorId], [kw.uuid])).toEqual([]);
      // A retired id no longer in semantic_retired_vectors (deleted moments ago) resolves nothing.
      await env.DB.prepare("DELETE FROM semantic_retired_vectors WHERE vector_id = ?").bind(r1.vectorId).run();
      expect(await store.blocksFor(WORK_ID, [r1.vectorId], [])).toEqual([]);
      // All kinds in one call: one statement, each row once.
      expect(ids(await store.blocksFor(WORK_ID, ["zz-section", r1.vectorId, r2.vectorId, n1.vectorId], [kw.uuid, n1.uuid]))).toEqual(
        [[n1.uuid, "zz-section", false], [n2.uuid, "zz-section", false], [kw.uuid, null, false]].sort(),
      );
    });

    // Spec 5.3: a search reads the rows it returns, not the graph. The single statement with three ORed
    // IN branches scanned every block row of the graph on each search (measured on the owner's index:
    // about 9,500 rows a search).
    it("blocksFor reads rows in proportion to what it returns, not to the graph's blocks", async () => {
      const [r1] = await seed0008Era(WORK_ID, [{ title: "zz Era", texts: ["zz era one"] }]);
      const store = semanticStore();
      const state = (await store.state(WORK_ID))!;
      const doc = (n: number, pageId: string) =>
        toDocument(WORK_ID, { uuid: `00000000-0000-4000-a000-${String(n).padStart(12, "0")}`, pageId, pageTitle: "zz New", breadcrumb: [], text: `zz block ${n}`, tags: [] });
      const filler = await Promise.all(Array.from({ length: 900 }, (_, i) => doc(i + 10, `zz-page-${i % 30}`)));
      const [n1, n2, kw] = await Promise.all([doc(1, "zz-page-new"), doc(2, "zz-page-new"), doc(3, "zz-page-kw")]);
      for (let i = 0; i < filler.length; i += 50) await store.commit({ upserts: filler.slice(i, i + 50), deleteVectorIds: [], state });
      await store.commit({ upserts: [n1, n2, kw], deleteVectorIds: [], state });
      await store.commitSections({
        graphId: WORK_ID, pageUuid: "zz-page-new", upserts: [{ vectorId: "zz-section", ordinal: 0, hash: "h", members: 2, words: 6 }],
        deleteSectionIds: [], members: [{ sectionVectorId: "zz-section", uuids: [n1.uuid, n2.uuid] }], deleteRetiredIds: [], day: "2026-12-18", embedded: 1,
      });
      const { db, measured } = meteredDb();
      // 50 vector ids (one section, one retired, 48 stale) and 50 keyword uuids (one stored), as a search sends.
      const stale = Array.from({ length: 48 }, (_, i) => `zz-stale-${i}`);
      const missing = Array.from({ length: 49 }, (_, i) => `11111111-0000-4000-a000-${String(i).padStart(12, "0")}`);
      const rows = await new SemanticStore(db).blocksFor(WORK_ID, ["zz-section", r1.vectorId, ...stale], [kw.uuid, ...missing]);
      expect(rows.map((r) => r.uuid).sort()).toEqual([n1.uuid, n2.uuid, kw.uuid, r1.uuid].sort());
      const read = measured.reduce((n, m) => n + m.rowsRead, 0);
      // 4 rows returned from 904 stored. The cost is the lists, not the graph: the 50 vector ids are read
      // twice and the 50 uuids once, with an index probe each, plus a few rows per hit (322 measured, and
      // the same with 304 stored). The ORed statement read 1,060 here and 460 with 304 stored.
      expect(read).toBeLessThanOrEqual(350);
    });

    it("semantic_search answers a section hit with its best member; with a tag, a section with no tagged member is dropped while a keyword hit stays", async () => {
      const alpha = work.addPage("zz Alpha");
      const meetings = work.addBlock(alpha, "zz Meetings");
      const decision = work.addBlock(alpha, "zz decision on pricing", { parent: meetings });
      work.addBlock(alpha, "zz lunch order", { parent: meetings });
      const ops = work.addPage("zz Ops");
      const tagged = work.addBlock(ops, "zz pricing runbook", { tags: ["ops"] });
      await drain();
      const body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "pricing decision" })).text);
      const first = body.results.find((r: { uuid: string }) => r.uuid === decision);
      expect(first).toMatchObject({ page: "zz Alpha", breadcrumb: ["zz Meetings"], text: "zz decision on pricing", "semantic-rank": 1 });
      expect(body.results.map((r: { uuid: string }) => r.uuid)).not.toContain(meetings);

      const filtered = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "pricing runbook", tag: "ops" })).text);
      expect(filtered.results.map((r: { uuid: string }) => r.uuid)).toEqual([tagged]);
      expect(filtered.results[0]["found-by"].sort()).toEqual(["keyword", "semantic"]);
      const noKeyword = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "pricing decision", tag: "ops" })).text);
      expect(noKeyword.results.map((r: { uuid: string }) => r.uuid)).toEqual([tagged]);
    });

    it("semantic_search ranks a section's members by their own similarity, as a block index would; a member sharing nothing with the query is left out", async () => {
      const atlas = work.addPage("zz Atlas");
      const outage = work.addBlock(atlas, "zz Postmortem: the outage on Tuesday was a bad config deploy");
      const hiring = work.addBlock(atlas, "zz Interviewing two backend engineers");
      const recruit = work.addBlock(atlas, "zz Recruit a contractor");
      await drain();
      expect(new Set([await sectionOf(outage), await sectionOf(hiring), await sectionOf(recruit)]).size).toBe(1);
      embedder.calls = [];
      const q = "Are we hiring?";
      const body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q })).text);
      // Each member is a hit at the cosine of its own block document, nearest first.
      const cos = (text: string) => {
        const a = fakeEmbed(q);
        const b = fakeEmbed(documentText({ pageTitle: "zz Atlas", breadcrumb: [], text }));
        return a.reduce((sum, x, i) => sum + x * b[i], 0);
      };
      const expected = [
        { uuid: hiring, similarity: cos("zz Interviewing two backend engineers") },
        { uuid: recruit, similarity: cos("zz Recruit a contractor") },
      ].sort((x, y) => y.similarity - x.similarity);
      expect(expected.every((e) => e.similarity > 0)).toBe(true);
      expect(body.results.map((r: { uuid: string; similarity: number; "semantic-rank": number }) => [r.uuid, r.similarity, r["semantic-rank"]])).toEqual(
        expected.map((e, i) => [e.uuid, Number(e.similarity.toFixed(3)), i + 1]),
      );
      expect(body.results.map((r: { uuid: string }) => r.uuid)).not.toContain(outage);
      // One embedding of the query, then one call for the section's block documents.
      expect(embedder.calls.map((c) => [...c].sort())).toEqual([
        [q],
        ["zz Atlas > zz Interviewing two backend engineers", "zz Atlas > zz Postmortem: the outage on Tuesday was a bad config deploy", "zz Atlas > zz Recruit a contractor"],
      ]);
    });

    it("semantic_search re-ranks at most MEMBER_EMBEDS_PER_SEARCH blocks and MEMBER_EMBED_CHARS characters, whole sections in vector order; a section past either keeps one hit, its pick, at the section's similarity", async () => {
      // Sections of three blocks: the 17th would take the re-rank to 51 blocks.
      const groups = Math.floor(MEMBER_EMBEDS_PER_SEARCH / 3) + 1;
      const fit = (groups - 1) * 3;
      for (let i = 0; i < groups; i++) {
        const page = work.addPage(`zz Recruiting ${i}`);
        work.addBlock(page, `zz recruit note ${i} first`);
        work.addBlock(page, `zz recruit note ${i} second longer`);
        work.addBlock(page, `zz recruit note ${i} third`);
      }
      await drain();
      expect(await sectionRows()).toHaveLength(groups);
      embedder.calls = [];
      const body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "Are we hiring?", limit: 50 })).text);
      const semantic = body.results.filter((r: { "found-by": string[] }) => r["found-by"].includes("semantic"));
      // 16 sections re-ranked (48 blocks), the 17th one hit: its longest member, by pickMember.
      expect(semantic).toHaveLength(fit + 1);
      expect(embedder.calls.map((c) => c.length)).toEqual([1, fit]);
      const embedded = new Set(embedder.calls[1]);
      const past = semantic.filter((r: { page: string; text: string }) => !embedded.has(`${r.page} > ${r.text}`));
      expect(past).toHaveLength(1);
      expect(past[0].text).toMatch(/^zz recruit note \d+ second longer$/);
      // Stage 4: a pick past the limit stands for its section too, so it carries section-blocks, as every re-ranked member does.
      expect(past[0]["section-blocks"]).toBe(3);
      expect(semantic.every((r: { "section-blocks"?: number }) => r["section-blocks"] === 3)).toBe(true);
    });

    it("semantic_search stops the re-rank at MEMBER_EMBED_CHARS characters before the block limit, at the first section that does not fit; the sections past it keep a hit each", async () => {
      // Long blocks near the query (one 1,500-character document each), then a short block further away.
      const pages = Math.ceil(MEMBER_EMBED_CHARS / DOCUMENT_CHARS) + 1;
      for (let i = 0; i < pages; i++) work.addBlock(work.addPage(`zz Long ${i}`), `zz hiring ${i} ${"recruit ".repeat(250)}`.trim());
      const short = work.addBlock(work.addPage("zz Short"), `zz hiring ${"lorem ".repeat(20)}`.trim());
      await drain();
      embedder.calls = [];
      const body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "Are we hiring?", limit: 50 })).text);
      const sent = embedder.calls.slice(1).flat();
      expect(embedder.calls).toHaveLength(2);
      expect(sent.reduce((n, t) => n + t.length, 0)).toBeLessThanOrEqual(MEMBER_EMBED_CHARS);
      expect(sent).toHaveLength(Math.floor(MEMBER_EMBED_CHARS / DOCUMENT_CHARS));
      expect(sent.every((t) => t.startsWith("zz Long "))).toBe(true);
      // The short block would fit the characters left, but it comes after a section that did not.
      const semantic = body.results.filter((r: { "found-by": string[] }) => r["found-by"].includes("semantic"));
      expect(semantic).toHaveLength(pages + 1);
      expect(semantic.at(-1).uuid).toBe(short);
    });

    it("semantic_search fails the call, naming the member ranking, when the member embedding fails", async () => {
      const atlas = work.addPage("zz Atlas");
      work.addBlock(atlas, "zz Postmortem: the outage on Tuesday was a bad config deploy");
      work.addBlock(atlas, "zz Interviewing two backend engineers");
      await drain();
      const embed = embedder.embed.bind(embedder);
      let calls = 0;
      embedder.embed = async (texts: string[]) => {
        calls += 1;
        if (calls === 2) throw new Error("model down");
        return embed(texts);
      };
      const failed = await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "Are we hiring?" });
      expect(failed).toEqual({ isError: true, text: "section member ranking failed: model down" });
    });

    it.each([
      ["rank memory", { rank: "memory" }],
      ["updated_after", { updated_after: "2020-01-01" }],
    ])("a stale section id (its rows deleted after the Vectorize answer) never reaches the signals request (%s)", async (_label, extra) => {
      const page = work.addPage("zz P");
      work.addBlock(page, "zz quarterly budget review");
      const kept = work.addBlock(work.addPage("zz Q"), "zz budget kept");
      await drain();
      const sections = await sectionRows();
      expect([...index.vectors.keys()].sort()).toEqual(sections.map((s) => s.vector_id).sort());
      await env.DB.prepare("DELETE FROM semantic_blocks WHERE page_uuid = ?").bind(page).run();
      work.signalsRequests = [];
      const result = await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "money budget", ...extra });
      expect(result.isError, result.text).toBe(false);
      const sent = work.signalsRequests.flatMap((u) => u.searchParams.get("ids")!.split(","));
      expect(sent).toEqual([kept]);
    });

    it("memory mode ranks a section hit with the picked block's signals", async () => {
      const page = work.addPage("zz Alpha");
      const fresh = work.addBlock(page, "zz unrelated words", { signals: { ageDays: 0, referenceCount: 31 } });
      const picked = work.addBlock(page, "zz warehouse pallets", { signals: { ageDays: 180, referenceCount: 3 } });
      await drain();
      const body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "warehouse pallets", rank: "memory" })).text);
      const hit = body.results.find((r: { uuid: string }) => r.uuid === picked);
      expect(hit).toMatchObject({ "reference-count": 3, importance: 1.2, recency: 0.5 });
      expect(body.results.map((r: { uuid: string }) => r.uuid)).not.toContain(fresh);
    });
  });

  describe("section fields, short weighting and status (plan 2026-12-18 stage 4)", () => {
    const MULTI = "inventory level reporting";

    /** Crafted vectors: the query is axis 0; a section's text and each member's document get the vector given. */
    function craftedPage(crafted: CraftedEmbedder, title: string, texts: string[], sectionCos: number, memberCos: (number | null)[]): string[] {
      const page = work.addPage(title);
      const uuids = texts.map((text) => work.addBlock(page, text));
      const sections = sectionTexts(title, uuids.map((uuid, i) => ({ uuid, breadcrumb: [], text: texts[i] })));
      expect(sections).toHaveLength(1);
      crafted.vectors.set(sections[0], unitAt(sectionCos));
      texts.forEach((text, i) => {
        const cos = memberCos[i];
        crafted.vectors.set(documentText({ pageTitle: title, breadcrumb: [], text }), cos === null ? axis(2) : unitAt(cos));
      });
      return uuids;
    }

    it("section-blocks is the hit's section's block count, present only above 1: three, two and one block in one result; never on a title-only hit", async () => {
      const crafted = new CraftedEmbedder();
      embedder = crafted;
      crafted.vectors.set(MULTI, axis(0));
      const [three] = craftedPage(crafted, "zz Three", ["zz pallet audit notes", "zz second item", "zz third item"], 0.6, [0.6, null, null]);
      const [two] = craftedPage(crafted, "zz Two", ["zz forklift checklist items", "zz other item"], 0.55, [0.55, null]);
      const one = craftedBlock(crafted, "zz One", "none", "zz reorder point summary", 0.5);
      await drain();
      expect((await sectionRows()).map((s) => s.members).sort()).toEqual([1, 2, 3]);
      const body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: MULTI })).text);
      const byUuid = new Map(body.results.map((r: { uuid: string }) => [r.uuid, r]));
      expect(byUuid.get(three)).toMatchObject({ "section-blocks": 3, similarity: 0.6 });
      expect(byUuid.get(two)).toMatchObject({ "section-blocks": 2, similarity: 0.55 });
      expect(byUuid.get(one)).toMatchObject({ similarity: 0.5 });
      expect(byUuid.get(one)).not.toHaveProperty("section-blocks");
      // The field sits after text, so the rest of the hit's shape is unchanged.
      expect(Object.keys(byUuid.get(three) as object)).toEqual([
        "uuid", "resource", "page", "page-id", "breadcrumb", "text", "section-blocks", "score", "found-by", "similarity", "semantic-rank", "keyword-rank",
      ]);
      // A title-only hit on a member of the three-block section matched no section: no section-blocks.
      crafted.vectors.set("zz pallet audit", axis(0));
      const titleOnly = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "zz pallet audit", min_similarity: 1 })).text);
      const kw = titleOnly.results.find((r: { uuid: string }) => r.uuid === three);
      expect(kw).toMatchObject({ "found-by": ["keyword"], similarity: null });
      expect(kw).not.toHaveProperty("section-blocks");
    });

    it("short weighting counts a re-ranked member's own words: a short block is demoted alone or packed in a longer section; raw similarities unchanged", async () => {
      const crafted = new CraftedEmbedder();
      embedder = crafted;
      crafted.vectors.set(MULTI, axis(0));
      expect(contentWords(MULTI)).toHaveLength(RANKED_QUERY_WORDS);
      const alone = craftedBlock(crafted, "zz Alpha", "none", "Stock dashboards", 0.58);
      // Three two-word blocks, one section of 6 words; only the first shares anything with the query.
      const [packed] = craftedPage(crafted, "zz Beta", ["Stock levels", "Pallet counts", "Reorder points"], 0.6, [0.55, null, null]);
      const long = craftedBlock(crafted, "zz Gamma", "none", "Stock on hand", 0.46);
      await drain();
      expect((await sectionRows()).map((s) => [s.members, s.words]).sort()).toEqual([[1, 2], [1, 3], [3, 6]]);
      const body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: MULTI })).text);
      // Each is a hit at its own similarity, so each is weighed by its own two words, though the packed
      // block's section has 6: 0.58 x SHORT_BLOCK_WEIGHT = 0.435 and 0.55 x SHORT_BLOCK_WEIGHT = 0.4125 fall below 0.46.
      expect(0.58 * SHORT_BLOCK_WEIGHT).toBeLessThan(0.46);
      expect(0.55 * SHORT_BLOCK_WEIGHT).toBeLessThan(0.58 * SHORT_BLOCK_WEIGHT);
      expect(body.results.map((r: { uuid: string }) => r.uuid)).toEqual([long, alone, packed]);
      expect(body.results.map((r: { similarity: number; "semantic-rank": number }) => [r.similarity, r["semantic-rank"]])).toEqual([
        [0.46, 1], [0.58, 2], [0.55, 3],
      ]);
    });

    it("a retired block hit keeps the per-block rule: its own two words demote it, during the rebuild", async () => {
      const crafted = new CraftedEmbedder();
      embedder = crafted;
      crafted.vectors.set(MULTI, axis(0));
      const [short, long] = await seed0008Era(WORK_ID, [
        { title: "zz Era Short", texts: ["Stock dashboards"] },
        { title: "zz Era Long", texts: ["Stock on hand"] },
      ]);
      await index.upsert([
        { id: short.vectorId, values: unitAt(0.58), namespace: WORK_ID },
        { id: long.vectorId, values: unitAt(0.46), namespace: WORK_ID },
      ]);
      const body = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: MULTI })).text);
      expect(body.results.map((r: { uuid: string; similarity: number; "semantic-rank": number }) => [r.uuid, r.similarity, r["semantic-rank"]])).toEqual([
        [long.uuid, 0.46, 1],
        [short.uuid, 0.58, 2],
      ]);
      for (const r of body.results) expect(r).not.toHaveProperty("section-blocks");
      // A two-content-word question demotes nothing, retired or not.
      crafted.vectors.set("stock reporting", axis(0));
      const plain = JSON.parse((await callTool(semanticEnv(), "semantic_search", { graph: "work", q: "stock reporting" })).text);
      expect(plain.results.filter((r: { "found-by": string[] }) => r["found-by"].includes("semantic")).map((r: { uuid: string }) => r.uuid)).toEqual([short.uuid, long.uuid]);
    });

    it("sectionsFor answers each id that is a section of the graph with its page, by primary key; a retired id, a stale id and another graph's section are absent", async () => {
      const [retired] = await seed0008Era(WORK_ID, [{ title: "zz Era", texts: ["zz era one"] }]);
      await expireLeases();
      const page = work.addPage("zz Built");
      work.addBlock(page, "zz built one");
      await drain();
      const sections = await sectionRows();
      const built = sections.find((x) => x.page_uuid === page)!;
      const era = sections.find((x) => x.page_uuid === retired.pageId)!;
      const store = semanticStore();
      expect(await store.sectionsFor(WORK_ID, [built.vector_id, era.vector_id, retired.vectorId, "zz-stale"])).toEqual(
        new Map([[built.vector_id, page], [era.vector_id, retired.pageId]]),
      );
      expect(await store.sectionsFor(HOME_ID, [built.vector_id])).toEqual(new Map());
      expect(await store.sectionsFor(WORK_ID, [])).toEqual(new Map());
    });

    async function status(graph = "work", e: Env = semanticEnv("5000")) {
      const result = await callTool(e, "semantic_index_status", { graph });
      expect(result.isError, result.text).toBe(false);
      return JSON.parse(result.text);
    }

    it(`semantic_index_status: pending-pages counts pages waiting, ${PENDING_PAGES_SHOWN} then "more than ${PENDING_PAGES_SHOWN}", and status stays building until it is 0`, async () => {
      // One block per page: the first run lists 100 blocks (2 feed pages of 50) and marks 100 pages; the listing is not finished.
      for (let p = 0; p < 150; p++) work.addBlock(work.addPage(`zz Pending ${String(p).padStart(3, "0")}`), `zz pending note ${p}`);
      expect(PAGES_PER_RUN * PAGE_SIZE).toBe(PENDING_PAGES_SHOWN);
      await run();
      expect(await dirtyRows()).toHaveLength(PENDING_PAGES_SHOWN);
      let s = await status();
      expect(s).toMatchObject({ status: "building", "pending-pages": PENDING_PAGES_SHOWN, "refused-pages": 0, "indexed-sections": 0 });
      // The second run ends the listing (150 pages dirty) and its section step builds 10.
      await expireLeases();
      await run();
      expect(await dirtyRows()).toHaveLength(140);
      s = await status();
      expect(s).toMatchObject({ status: "building", "pending-pages": `more than ${PENDING_PAGES_SHOWN}`, "refused-pages": 0, "indexed-sections": 10 });
      // Draining: exactly 100 waiting reads 100, and ready only at 0.
      for (let i = 0; i < 4; i++) {
        await expireLeases();
        await run();
      }
      expect(await dirtyRows()).toHaveLength(PENDING_PAGES_SHOWN);
      s = await status();
      expect(s).toMatchObject({ status: "building", "pending-pages": PENDING_PAGES_SHOWN, "indexed-sections": 50 });
      await expireLeases();
      await drain();
      s = await status();
      expect(s).toMatchObject({ status: "ready", "pending-pages": 0, "refused-pages": 0, "indexed-sections": 150, "indexed-blocks": 150 });
      expect(s.index).toMatchObject({ "stored-vectors": 150, "stored-blocks": 150 });
    });

    it(`semantic_index_status: a page over ${SECTION_PAGE_ROWS.toLocaleString("en-NZ")} rows is under refused-pages, not pending, and does not hold the graph in building`, async () => {
      const ok = work.addBlock(work.addPage("zz Ok"), "zz fine");
      const big = work.addPage("zz Big");
      for (let i = 0; i <= SECTION_PAGE_ROWS; i++) work.addBlock(big, `zz ${i}`);
      await drain(WORK_ID, 80);
      expect(await dirtyRows()).toEqual([{ page_uuid: big, refused: `page has more than ${SECTION_PAGE_ROWS.toLocaleString("en-NZ")} indexed blocks; the limit is ${SECTION_PAGE_ROWS.toLocaleString("en-NZ")}` }]);
      expect(ok).toBeTruthy();
      const s = await status();
      expect(s).toMatchObject({ status: "ready", "pending-pages": 0, "refused-pages": 1, "indexed-sections": 1, "indexed-blocks": SECTION_PAGE_ROWS + 2 });
      // The refused page is named, with its reason and what to do (spec 3.4).
      expect(s["refused-page"]).toEqual({
        "page-id": big,
        reason: `page has more than ${SECTION_PAGE_ROWS.toLocaleString("en-NZ")} indexed blocks; the limit is ${SECTION_PAGE_ROWS.toLocaleString("en-NZ")}. ${REFUSED_PAGE_FIX}`,
      });
      expect(Object.keys(s).indexOf("refused-page")).toBe(Object.keys(s).indexOf("refused-pages") + 1);
    });

    it("semantic_index_status: indexed-sections is the graph's vectors, retired block vectors included mid-rebuild; index.stored-vectors is sum(vectors) across graphs; costs state rows and one LIMIT 101 read", async () => {
      // Work: three pages built into sections. Then home connects with two 0008-era blocks, still retired (no run since).
      for (let p = 0; p < 3; p++) work.addBlock(work.addPage(`zz Work ${p}`), `zz work note ${p}`);
      await drain();
      await graphs().add({
        alias: "home", graphId: HOME_ID, graphName: "Home", mode: "read", permission: "read", expiresAt: null, token: HOME_TOKEN,
      });
      await seed0008Era(HOME_ID, [{ title: "zz Era Home", texts: ["zz home one", "zz home two"] }]);
      const vectorsOf = async (g: string) =>
        (await env.DB.prepare("SELECT vectors FROM semantic_state WHERE graph_id = ?").bind(g).first<{ vectors: number }>())!.vectors;
      expect(await vectorsOf(WORK_ID)).toBe(3);
      expect(await vectorsOf(HOME_ID)).toBe(2);
      const work_ = await status();
      expect(work_).toMatchObject({ "indexed-sections": 3, "indexed-blocks": 3 });
      expect(work_.index).toMatchObject({ "stored-vectors": 5, "stored-blocks": 5, vectors: index.vectors.size });
      const home_ = await status("home");
      expect(home_).toMatchObject({ "indexed-sections": 2, "indexed-blocks": 2, status: "building", "pending-pages": 0 });
      expect(home_.index["stored-vectors"]).toBe(5);
      await expectExactVectors();

      // 150 dirty pages and a refused one on work: the status call reads state rows by primary key or
      // as sums, and the dirty rows only through the pending read's LIMIT 101 and the refused count.
      const store = semanticStore();
      const state = (await store.state(WORK_ID))!;
      await store.commit({ upserts: [], deleteVectorIds: [], dirty: Array.from({ length: 150 }, (_, i) => `zz-p-${String(i).padStart(3, "0")}`), state });
      await store.refusePage(WORK_ID, "zz-p-000", "zz reason", []);
      const { db, measured } = meteredDb();
      const result = await callTool({ ...semanticEnv("5000"), DB: db } as Env, "semantic_index_status", { graph: "work" });
      expect(result.isError, result.text).toBe(false);
      expect(JSON.parse(result.text)).toMatchObject({ "pending-pages": `more than ${PENDING_PAGES_SHOWN}`, "refused-pages": 1 });
      const semantic = measured.filter((m) => m.sql.includes("semantic_"));
      const states = (await env.DB.prepare("SELECT count(*) AS n FROM semantic_state").first<{ n: number }>())!.n;
      expect(states).toBe(2);
      // Measured: the state row (1); the block counts (1 + each state row); sectionCounts: the state row,
      // the pending read stopping at PENDING_PAGES_SHOWN + 1 rows (plus the one refused row it steps over)
      // and the refused count through semantic_dirty_refused (1 row, not the 150 pending); sum(vectors)
      // (each state row). No other table is read and nothing is written.
      expect(semantic.map((m) => [m.sql.replace(/\s+/g, " ").trim().slice(0, 40), m.rowsRead, m.rowsWritten])).toEqual([
        ["SELECT * FROM semantic_state WHERE graph", 1, 0],
        ["SELECT coalesce((SELECT blocks FROM sema", 1 + states, 0],
        // + 1: the refused page's uuid and reason, through semantic_dirty_refused (its one row).
        ["SELECT coalesce((SELECT vectors FROM sem", 1 + (PENDING_PAGES_SHOWN + 1) + 1 + 1 + 1, 0],
        ["SELECT coalesce(sum(vectors), 0) AS n FR", states, 0],
      ]);
      for (const m of semantic) expect(m.sql).not.toMatch(/FROM semantic_(blocks|sections|retired_vectors)/);
    });
  });
});
