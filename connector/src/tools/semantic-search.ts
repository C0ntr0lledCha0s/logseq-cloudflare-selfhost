import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  DAILY_EMBED_CHUNKS,
  DAILY_SECTION_BLOCKS,
  DEFAULT_HALF_LIFE_DAYS,
  DIMENSIONS,
  EMBEDDING_MODEL,
  KEYWORD_LIMIT,
  KEYWORD_TERM_LIMIT,
  MEMBER_EMBEDS_PER_SEARCH,
  MEMBER_EMBED_CHARS,
  PENDING_PAGES_SHOWN,
  RANKED_QUERY_WORDS,
  RELATED_LIMIT,
  RELATED_TEXT_CHARS,
  RELATED_TOP_K,
  SECTION_PAGE_ROWS,
  SEMANTIC_TOP_K,
  SHORT_BLOCK_WORDS,
  SIGNALS_LIMIT,
  type SemanticBindings,
} from "../semantic/config";
import { documentText } from "../semantic/document";
import { BindingError } from "../semantic/indexer";
import {
  type KeywordResult,
  type MemoryFactors,
  type RankingSignal,
  applyMemoryRanking,
  contentWords,
  cosine,
  demoteShortBlocks,
  distinctiveTerms,
  mergeKeywordLists,
  memoryFactors,
  phraseFirst,
  pickMember,
  wordCount,
} from "../semantic/ranking";
import { reciprocalRankFusion } from "../semantic/rrf";
import { statusFields } from "../semantic/status";
import type { SemanticStore, StoredBlock } from "../semantic/store";
import type { OnSuccess } from "./readable";
import { ALIAS_PATTERN, GRAPH_PARAM_DESCRIPTION, annotationsFor } from "./spec.mjs";
import { ToolError, runTool, textResult, thousands } from "./common";
import { type GraphAccess, graphFetch, resolveGraph } from "./semantic";

export const SEMANTIC_HELP =
  `For questions about meaning rather than exact words ("what did we decide about pricing?"), use semantic_search: it combines meaning-based and title search. Each hit's similarity is its cosine similarity to the query from the @cf/baai/bge-small-en-v1.5 model (higher is closer; null when only title search found it), and semantic-rank and keyword-rank are its place in each search. The index embeds sections, not single blocks: a page's top-level block with everything under it, or several short top-level blocks packed together. Hits are still blocks: search takes the blocks of the nearest sections, whole sections nearest first, up to ${MEMBER_EMBEDS_PER_SEARCH} blocks and ${thousands(MEMBER_EMBED_CHARS)} characters, and gives each its own similarity to the query (a block that shares nothing with it is left out); a section past that limit gives one hit, its block with the most of the query's words (ties go to the shallowest), at the section's similarity. section-blocks, only when the hit's section holds more than one block, is how many blocks that section holds; for the blocks around a hit, read its page with get_page_outline rather than searching again. Judge a match by similarity and keyword-rank rather than score, and compare similarities within one search rather than against a fixed number. In a question of three or more content words (words of three or more letters other than common ones such as what, did, about; so the pricing question above has two), short blocks (${SHORT_BLOCK_WORDS} words or fewer, counted in the block's own text, so a short label with children counts too) rank lower by meaning, and so does a hit past the limit whose whole section is that short (their similarity is reported unchanged), and title search looks for its three longest words separately as well as the whole phrase, keeping a title only when it holds the whole phrase or at least two of those words (an exact or containing title stays first), so put the distinctive words in the question. Pass min_similarity to drop weak meaning matches; below-min-similarity says how many it dropped. semantic_index_status says how much of a graph is indexed: its status stays building until pending-pages is 0 (pages waiting to be re-embedded, shown as "more than ${PENDING_PAGES_SHOWN}" past ${PENDING_PAGES_SHOWN}), a page with more than ${thousands(SECTION_PAGE_ROWS)} indexed blocks is refused and counted in refused-pages, and refused-page names one such page with what to do (split it, or tag part of it #private; title search still finds it), and at most ${thousands(DAILY_EMBED_CHUNKS)} sections a day are embedded across graphs (past that the error says so and the rest waits for 00:00 UTC), and sections are written for at most ${thousands(DAILY_SECTION_BLOCKS)} blocks a day across graphs unless the owner set another number (semantic_index_status gives the one in use as index.daily-section-blocks; a large rebuild then reads building with "daily section write budget reached" and carries on after 00:00 UTC, and at 0 it reads "section writes are paused" until the owner raises it; search works meanwhile on what is indexed). Blocks tagged #private are never indexed and never appear in a section, and search_graph (semantic_search's keyword leg) leaves out Private content as datalog_query does. rank defaults to "relevance", which is the order above and unchanged. For the current state of something ("what is the starter tier price now?"), pass rank: "memory": each hit's score becomes relevance x recency x importance, where relevance is the relevance-mode score, recency is 0.5 ^ (age in days / half_life_days) floored at 0.5 (1 when the block has no updated-at; half_life_days 1-3650, default 90), and importance is 1 + 0.1 x log2(1 + references: for a page, from other pages; for a block, from any other block, its own page included), capped at 1.5, then halved once if the hit is a done or canceled task, carries one of demote_tags (up to 10, on the block, an ancestor or its page, case-insensitive) or has one of demote_property's values ({property: ident, values: 1-10 titles}, on the block, else its page, case-insensitive). So recency runs 0.5 to 1 and importance 0.5 to 1.5. Memory mode re-orders every candidate before applying limit, never drops one, and reports relevance, recency, importance, updated-at, reference-count and demoted-by on each hit, with rank and half-life-days at the top; read relevance beside score to see why a hit moved. Recency is the block's own last edit (an edit to a child does not count). A hit deleted since it was indexed gets recency 1 and importance 1. demote_tags only sees indexed blocks' tags, so a title-only hit outside the index is never demoted by tag (demote_property still applies). Use relevance mode for what was decided back then; memory mode for what holds now. half_life_days, demote_tags and demote_property without rank: "memory" are refused, and a failed lookup of the ranking signals fails the call as ranking signals: <reason>. In either rank, updated_after (YYYY-MM-DD, read as midnight UTC, or a full ISO date-time with seconds and Z or an offset, such as 2026-11-08T10:00:00+13:00; anything else is refused as updated_after: not an ISO date) drops every hit last updated before it, including one with no updated-at and one deleted since it was indexed. It runs after tag and before min_similarity, on both searches before they are merged, so semantic-rank and keyword-rank count only what it kept, and before-updated-after says how many hits it dropped (each once, whichever searches found it); it costs one extra request to the sync server, as memory mode does.` +
  ` suggest_links also takes related: true, which lists at most ${RELATED_LIMIT} pages close in meaning to the draft that it does not name (pages it suggests, already linked, ambiguous or excluded are left out, and so are journals and pages tagged private), from the ${RELATED_TOP_K} index sections nearest one embedding of the draft's first ${thousands(RELATED_TEXT_CHARS)} characters with links, code and other masked text removed. Each has its page, its best section's similarity and the reason "related by meaning"; they are verified with the suggestions and never added to linked_text, so decide yourself whether to link one.`;

/** `semantic_search`'s description (spec 2026-12-03 section 4); every number in it comes from a constant. */
export const SEMANTIC_SEARCH_DESCRIPTION = `Search a graph by meaning and by title at once: blocks from the index sections nearest the query by embedding (a section is a page's top-level block with everything under it, or short top-level blocks packed together; each block is ranked by its own similarity), merged with search_graph's title matches (reciprocal rank fusion). Use it for questions and topics rather than exact words. Each hit has its page, breadcrumb and text, which search found it, its similarity (cosine, 0 to 1, null for a title-only match) and its semantic-rank and keyword-rank (null when that search did not return it). section-blocks, present only when the section the hit came from holds more than one block, is how many blocks it holds. For a query of three or more content words (words of three or more letters other than common ones such as what, did, about), short blocks rank lower by meaning (similarity stays raw), and the title search runs on the whole phrase and once for each of its three longest words: titles containing the phrase come first, then titles matching two or more of the words, more first (a title matching only one of them is left out); a shorter query is title-searched as one phrase only. min_similarity drops meaning matches below that similarity and reports how many in below-min-similarity. Blocks tagged #private (or under a #private block or page) are not indexed and never appear in a section, and the title search leaves Private content out too. rank: "memory" (default "relevance", unchanged) re-orders all candidates by relevance x recency (0.5 to 1, halving every half_life_days, default 90) x importance (0.5 to 1.5: references raise it (for a page, from other pages; for a block, from any other block, its own page included); a done or canceled task, a demote_tags tag or a demote_property value halves it once), then applies limit; it never filters. Each hit then has score (the product), relevance, recency, importance, updated-at, reference-count and demoted-by, and the response has rank and half-life-days. half_life_days, demote_tags and demote_property need rank: "memory". In either rank, updated_after (YYYY-MM-DD or an ISO date-time with seconds and a zone) drops hits last updated before it, or with no updated-at, before ranking, and reports how many in before-updated-after. connector_help has the details.`;

/** `semantic_index_status`'s description (spec 2026-12-03 section 4). */
/** What semantic_index_status tells the owner to do about a refused page (spec 3.4). */
export const REFUSED_PAGE_FIX = `Split the page, or tag part of it #private, to bring it to ${thousands(SECTION_PAGE_ROWS)} indexed blocks or fewer; title search still finds it`;

export const SEMANTIC_INDEX_STATUS_DESCRIPTION = `How much of a graph the semantic index holds: status (building, ready, full, error or skipped (end-to-end encrypted); status stays building until pending-pages is 0), indexed-blocks (the graph's indexed blocks), indexed-sections (the graph's stored section vectors; during the one-off rebuild after an upgrade it also counts the block vectors not yet replaced), pending-pages (pages waiting to be re-embedded; "more than ${PENDING_PAGES_SHOWN}" past ${PENDING_PAGES_SHOWN}), refused-pages (pages with more than ${thousands(SECTION_PAGE_ROWS)} indexed blocks, which are not sectioned and so not searchable by meaning; refused-page, present only then, names one of them with the reason and what to do), when it last changed and any error. index.vectors is Vectorize's own count; index.stored-vectors is the sections (and block vectors not yet replaced) stored across graphs, and index.stored-blocks the indexed blocks across graphs. max-vectors counts sections, not blocks: indexing stops as full when stored-vectors would pass it. index.daily-section-blocks is how many blocks a day have their sections written across graphs (the owner's setting; 0 means section writes are paused).`;

/** One hybrid search hit. Keyword-only hits outside the index carry just their title and resource. */
export interface SearchHit {
  uuid: string;
  resource: string;
  page?: string;
  "page-id"?: string;
  breadcrumb?: string[];
  text: string;
  /**
   * The number of blocks in the section the semantic leg matched for this hit, only when it holds
   * more than one (spec 2026-12-03 section 4); absent for a one-block section, a retired block vector
   * and a title-only hit.
   */
  "section-blocks"?: number;
  score: number;
  "found-by": string[];
  /** Raw cosine similarity from the index at 3 dp, or null when the semantic leg did not return the hit. */
  similarity: number | null;
  /** 1-based rank in each leg's list as fused (after the tag filter, updated_after and min_similarity), or null. */
  "semantic-rank": number | null;
  "keyword-rank": number | null;
  /** Memory mode only: the RRF score at 5 dp (score is then the product). */
  relevance?: number;
  /** Memory mode only, at 3 dp: 0.5 to 1. */
  recency?: number;
  /** Memory mode only, at 3 dp: 0.5 to 1.5. */
  importance?: number;
  /** Memory mode only: the block's or page's own last edit as ISO, or null. */
  "updated-at"?: string | null;
  "reference-count"?: number;
  "demoted-by"?: string[];
}

/** `semantic_search`'s arguments after zod; the ranking options are optional for direct callers. */
export interface HybridSearchArgs {
  graph: string;
  q: string;
  limit: number;
  tag?: string;
  min_similarity?: number;
  rank?: "relevance" | "memory";
  half_life_days?: number;
  demote_tags?: string[];
  demote_property?: { property: string; values: string[] };
  updated_after?: string;
}

export interface HybridSearchResult {
  rank?: "memory";
  "half-life-days"?: number;
  results: SearchHit[];
  index: { status: string; blocks: number };
  "before-updated-after"?: number;
  "below-min-similarity"?: number;
}

export interface SemanticMatch {
  id: string;
  similarity: number;
}

export interface HybridSearchDeps {
  access: GraphAccess;
  store: SemanticStore;
  bindings: SemanticBindings;
  /** The clock memory ranking measures age against; `Date.now` by default. */
  now?: () => number;
}

async function searchGraph(access: GraphAccess, alias: string, graphId: string, pat: string, q: string, limit: number) {
  const response = await graphFetch(access, alias, pat, {
    method: "GET",
    path: `/api/v1/graphs/${encodeURIComponent(graphId)}/search`,
    query: { q, types: "blocks,pages", limit },
  });
  const body = (await response.json()) as { results?: unknown };
  if (!Array.isArray(body.results)) throw new Error("searchGraph returned no results array");
  return body.results as KeywordResult[];
}

/**
 * `getBlocks` `view=signals` (patch 0035) for `uuids`, in one request: each found uuid's signal, and
 * the uuids the server lists under `missing` (deleted, hidden or in the Recycle bin). A sync error
 * is thrown as `graphFetch` throws it; a body with no blocks array throws a plain Error.
 */
export async function requestSignals(
  access: GraphAccess,
  alias: string,
  graphId: string,
  pat: string,
  uuids: string[],
  property?: string,
): Promise<{ signals: Map<string, RankingSignal>; missing: string[] }> {
  const response = await graphFetch(access, alias, pat, {
    method: "GET",
    path: `/api/v1/graphs/${encodeURIComponent(graphId)}/blocks`,
    query: { ids: uuids.join(","), view: "signals", ...(property === undefined ? {} : { property }) },
  });
  const body = (await response.json()) as { blocks?: unknown; missing?: unknown };
  if (!Array.isArray(body.blocks)) throw new Error("getBlocks returned no blocks array");
  const signals = new Map<string, RankingSignal>();
  for (const b of body.blocks as Record<string, unknown>[]) {
    signals.set(String(b.uuid), {
      updatedAt: typeof b["updated-at"] === "number" ? b["updated-at"] : null,
      referenceCount: typeof b["reference-count"] === "number" ? b["reference-count"] : 0,
      status: typeof b.status === "string" ? b.status : null,
      propertyValues: Array.isArray(b["property-values"]) ? (b["property-values"] as unknown[]).map(String) : null,
    });
  }
  const missing = Array.isArray(body.missing) ? (body.missing as unknown[]).map(String) : [];
  return { signals, missing };
}

/**
 * `requestSignals` for semantic search's candidates: a uuid the server lists under `missing` is
 * absent. A failure fails the call as `ranking signals: <reason>`, keeping a sync error's
 * `ToolError` status.
 */
async function fetchSignals(
  access: GraphAccess,
  alias: string,
  graphId: string,
  pat: string,
  uuids: string[],
  property: string | undefined,
): Promise<Map<string, RankingSignal>> {
  try {
    return (await requestSignals(access, alias, graphId, pat, uuids, property)).signals;
  } catch (error) {
    const text = `ranking signals: ${error instanceof Error ? error.message : String(error)}`;
    throw error instanceof ToolError ? new ToolError(text, error.status) : new Error(text, { cause: error });
  }
}

/**
 * Refuses a memory-only option given without `rank: "memory"`, in argument order, so an option is
 * never silently ignored (design 2026-11-08 section 3.6). An empty `demote_tags` is a no-op either way.
 */
function refuseIgnoredOptions(args: HybridSearchArgs): void {
  if (args.rank === "memory") return;
  const given: [string, boolean][] = [
    ["half_life_days", args.half_life_days !== undefined],
    ["demote_tags", (args.demote_tags?.length ?? 0) > 0],
    ["demote_property", args.demote_property !== undefined],
  ];
  const first = given.find(([, present]) => present);
  if (first) throw new ToolError(`${first[0]} needs rank: "memory"`, "refused");
}

const ISO_DATE = /^(\d{4}-\d{2}-\d{2})(T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d))?$/;

/**
 * `updated_after` as ms: `YYYY-MM-DD` is midnight UTC; otherwise a full ISO date-time with seconds and
 * `Z` or an offset. The date part must round-trip, so `2026-02-30` is refused rather than rolled over.
 */
function parseUpdatedAfter(value: string): number {
  const match = ISO_DATE.exec(value);
  const day = match ? Date.parse(`${match[1]}T00:00:00Z`) : Number.NaN;
  const at = Date.parse(value);
  if (!match || Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== match[1] || Number.isNaN(at)) {
    throw new ToolError("updated_after: not an ISO date", "refused");
  }
  return at;
}

/**
 * The keyword leg. A query of fewer than `RANKED_QUERY_WORDS` content words is searched as one
 * phrase. A longer one is searched once per distinctive term and once as the whole phrase, in
 * parallel: the term lists are merged (a uuid only one term found is dropped) and the phrase list goes ahead of them, so an exact title
 * keeps rank 1. A failed search fails the call, naming the first failing one (terms, then phrase).
 */
async function keywordResults(access: GraphAccess, alias: string, graphId: string, pat: string, q: string) {
  if (contentWords(q).length < RANKED_QUERY_WORDS) return searchGraph(access, alias, graphId, pat, q, KEYWORD_LIMIT);
  const needles = [...distinctiveTerms(q), q];
  const settled = await Promise.allSettled(needles.map((t) => searchGraph(access, alias, graphId, pat, t, KEYWORD_TERM_LIMIT)));
  const lists: KeywordResult[][] = [];
  for (const [i, outcome] of settled.entries()) {
    if (outcome.status === "fulfilled") {
      lists.push(outcome.value);
      continue;
    }
    const reason: unknown = outcome.reason;
    const text = `keyword search for "${needles[i]}": ${reason instanceof Error ? reason.message : String(reason)}`;
    throw reason instanceof ToolError ? new ToolError(text, reason.status) : new Error(text, { cause: reason });
  }
  const phrase = lists.pop() ?? [];
  return phraseFirst(phrase, mergeKeywordLists(lists));
}

/**
 * One embedding of `q` and one Vectorize query in the graph's namespace for the `topK` nearest
 * vectors, with no values or metadata. A binding failure is thrown as a `BindingError`.
 */
export async function semanticMatches(
  bindings: SemanticBindings,
  graphId: string,
  q: string,
  topK = SEMANTIC_TOP_K,
): Promise<SemanticMatch[]> {
  return (await semanticQuery(bindings, graphId, q, topK)).matches;
}

/** `semanticMatches` with the query's vector, which `vectorHits` compares tied members against. */
async function semanticQuery(
  bindings: SemanticBindings,
  graphId: string,
  q: string,
  topK = SEMANTIC_TOP_K,
): Promise<{ vector: number[]; matches: SemanticMatch[] }> {
  try {
    const [vector] = await bindings.embedder.embed([q]);
    const { matches } = await bindings.index.query(vector, { topK, namespace: graphId });
    return { vector, matches: matches.map((m) => ({ id: m.id, similarity: m.score })) };
  } catch (error) {
    throw new BindingError("semantic query", error);
  }
}

/**
 * `semantic_search`: nearest blocks by embedding, and the keyword leg (`searchGraph` on the query, or
 * on its distinctive terms), merged by reciprocal rank fusion. With `tag`, only indexed blocks carrying that tag (on themselves, an
 * ancestor or their page) are kept, from both sides. With `min_similarity`, semantic hits whose raw
 * similarity is below it are dropped after the deleted-row, tag and `updated_after` filters, and counted. With
 * `updated_after`, hits updated before it (or with no updated-at) are dropped from both legs after the
 * tag filter, using the same signals request memory mode makes, and counted once each. With
 * `rank: "memory"`, one `view=signals` request fetches the candidates' ranking signals and the whole
 * fused list is re-ordered by relevance x recency x importance before `limit` is applied.
 */
export async function hybridSearch(deps: HybridSearchDeps, args: HybridSearchArgs): Promise<HybridSearchResult> {
  refuseIgnoredOptions(args);
  const cutoff = args.updated_after === undefined ? undefined : parseUpdatedAfter(args.updated_after);
  const memory = args.rank === "memory";
  const graph = await resolveGraph(deps.access, args.graph, false);
  const [{ vector: queryVector, matches: vectorMatches }, keyword] = await Promise.all([
    semanticQuery(deps.bindings, graph.graphId, args.q),
    keywordResults(deps.access, args.graph, graph.graphId, graph.pat, args.q),
  ]);
  const [blocks, state, counts] = await Promise.all([
    deps.store.blocksFor(graph.graphId, vectorMatches.map((m) => m.id), keyword.map((k) => k.uuid)),
    deps.store.state(graph.graphId),
    deps.store.counts(graph.graphId),
  ]);
  const byUuid = new Map(blocks.map((b) => [b.uuid, b]));
  const tag = args.tag?.toLowerCase();
  const allowed = (uuid: string) => tag === undefined || (byUuid.get(uuid)?.tags.includes(tag) ?? false);
  const pickedHits = await vectorHits(deps.bindings, queryVector, blocks, vectorMatches, args.q, tag);
  // Memory mode or updated_after: one signals request for the candidates that survived the deleted-row filter, semantic first.
  let signals = new Map<string, RankingSignal>();
  if (memory || cutoff !== undefined) {
    const candidates = [...new Set([...pickedHits.map((h) => h.uuid), ...keyword.map((k) => k.uuid)])].slice(0, SIGNALS_LIMIT);
    if (candidates.length > 0) {
      signals = await fetchSignals(deps.access, args.graph, graph.graphId, graph.pat, candidates, args.demote_property?.property);
    }
  }
  // updated_after keeps a hit updated at or after the cutoff; a missing uuid or a null updated-at is dropped.
  const recent = (uuid: string) => {
    const updatedAt = signals.get(uuid)?.updatedAt;
    return cutoff === undefined || (updatedAt != null && updatedAt >= cutoff);
  };
  const semanticHits = pickedHits;
  const taggedKeyword = keyword.map((k) => k.uuid).filter(allowed);
  const recentHits = semanticHits.filter((h) => recent(h.uuid));
  const keywordUuids = taggedKeyword.filter(recent);
  // Each hit updated_after dropped counts once, whichever searches found it.
  const tooOld = new Set([...semanticHits.map((h) => h.uuid), ...taggedKeyword].filter((uuid) => !recent(uuid))).size;
  // The floor compares the raw value, so 0.5996 is below 0.6 although it is reported as 0.600.
  const min = args.min_similarity;
  const floored = min === undefined ? recentHits : recentHits.filter((h) => h.similarity >= min);
  // Short hits are ordered lower for multi-word questions; reported similarities stay raw. A hit at its
  // own similarity (a re-ranked member, or a retired block vector) is weighed by its own words, and a
  // hit standing for its section (at the section's similarity) by the section's.
  const ownScored = new Set(pickedHits.filter((h) => h.own).map((h) => h.uuid));
  const wordsOf = (uuid: string) => {
    const b = byUuid.get(uuid);
    if (b === undefined) return undefined;
    return ownScored.has(uuid) ? wordCount(b.text) : (b.sectionWords ?? undefined);
  };
  const kept = demoteShortBlocks(floored, wordsOf, args.q);
  const similarityOf = new Map<string, number>();
  for (const h of kept) if (!similarityOf.has(h.uuid)) similarityOf.set(h.uuid, h.similarity);
  const semanticUuids = kept.map((h) => h.uuid);
  const keywordByUuid = new Map(keyword.map((k) => [k.uuid, k]));
  const all = reciprocalRankFusion({ semantic: semanticUuids, keyword: keywordUuids });
  const halfLifeDays = args.half_life_days ?? DEFAULT_HALF_LIFE_DAYS;
  const options = {
    now: (deps.now ?? Date.now)(),
    halfLifeDays,
    demoteTags: args.demote_tags ?? [],
    demoteValues: args.demote_property?.values ?? [],
  };
  // The whole fused list is re-ranked before the slice, so a hit below `limit` by relevance can rise into it.
  const ranked: ((typeof all)[number] & Partial<MemoryFactors> & { relevance?: number; final?: number })[] = memory
    ? applyMemoryRanking(all, (id) => memoryFactors(signals.get(id), byUuid.get(id)?.tags ?? [], options))
    : all;
  const fused = ranked.slice(0, args.limit);
  const results = fused.map((entry): SearchHit => {
    const { id, ranks } = entry;
    const score = memory ? entry.final! : entry.score;
    const stored: StoredBlock | undefined = byUuid.get(id);
    const foundBy = Object.keys(ranks);
    const similarity = similarityOf.get(id);
    const legs = {
      similarity: similarity === undefined ? null : Number(similarity.toFixed(3)),
      "semantic-rank": ranks.semantic ?? null,
      "keyword-rank": ranks.keyword ?? null,
      ...(memory ? memoryFields(entry as MemoryFactors & { relevance: number }, signals.get(id)) : {}),
    };
    if (stored) {
      // Only a hit the semantic leg found through a section; a title-only hit matched no section.
      const members = ranks.semantic !== undefined ? (stored.sectionMembers ?? 0) : 0;
      return {
        uuid: id,
        resource: "blocks",
        page: stored.pageTitle,
        "page-id": stored.pageId,
        breadcrumb: stored.breadcrumb,
        text: stored.text,
        ...(members > 1 ? { "section-blocks": members } : {}),
        score: Number(score.toFixed(5)),
        "found-by": foundBy,
        ...legs,
      };
    }
    const hit = keywordByUuid.get(id);
    if (!hit) throw new Error("fused a result from neither list");
    return { uuid: id, resource: hit.resource, text: hit.title, score: Number(score.toFixed(5)), "found-by": foundBy, ...legs };
  });
  const index = { status: state?.status ?? "not started", blocks: counts.graph };
  const head: Pick<HybridSearchResult, "rank" | "half-life-days"> = memory ? { rank: "memory", "half-life-days": halfLifeDays } : {};
  return {
    ...head,
    results,
    index,
    ...(cutoff === undefined ? {} : { "before-updated-after": tooOld }),
    ...(min === undefined ? {} : { "below-min-similarity": recentHits.length - floored.length }),
  };
}

/**
 * The semantic leg's hits, nearest first (spec 2026-12-03 section 3.5). The members of the nearest
 * sections (with `tag`, only members carrying it), whole sections in vector order up to
 * MEMBER_EMBEDS_PER_SEARCH blocks and MEMBER_EMBED_CHARS characters, are embedded in one call, each
 * as its block document, and each is a hit at its own similarity to `queryVector`: the order a block
 * index would give, so two blocks of one page (a stale and a current price) are both candidates; a
 * member at similarity 0 or below shares nothing with the query (a sibling matched) and is left out. A
 * section past the limit, and every section after it, is one hit, the member `pickMember` chooses, at
 * the section's similarity; a
 * retired block id is its own row at its own similarity while it carries the tag. An id with no row is
 * dropped: a vector whose rows are gone was deleted moments ago (Vectorize mutations are
 * asynchronous). A uuid found twice keeps its best similarity. `own` marks a hit at its own
 * similarity (a re-ranked member or a retired id), which short weighting counts by its own words.
 */
async function vectorHits(
  bindings: SemanticBindings,
  queryVector: number[],
  blocks: StoredBlock[],
  matches: SemanticMatch[],
  q: string,
  tag: string | undefined,
): Promise<{ uuid: string; similarity: number; own: boolean }[]> {
  const bySection = new Map<string, StoredBlock[]>();
  const retired = new Map<string, StoredBlock>();
  for (const b of blocks) {
    if (b.sectionVectorId !== null) bySection.set(b.sectionVectorId, [...(bySection.get(b.sectionVectorId) ?? []), b]);
    if (b.retired) retired.set(b.vectorId, b);
  }
  const carries = (b: StoredBlock) => tag === undefined || b.tags.includes(tag);
  const found: { uuid: string; similarity: number; own: boolean }[] = [];
  const expanded: { block: StoredBlock; document: string }[] = [];
  let chars = 0;
  let open = true;
  for (const { id, similarity } of matches) {
    const members = bySection.get(id);
    if (members === undefined) {
      const row = retired.get(id);
      if (row !== undefined && carries(row)) found.push({ uuid: row.uuid, similarity, own: true });
      continue;
    }
    const tagged = members.filter(carries);
    if (tagged.length === 0) continue;
    const documents = tagged.map((block) => ({ block, document: documentText(block) }));
    const size = documents.reduce((n, d) => n + d.document.length, 0);
    open &&= expanded.length + documents.length <= MEMBER_EMBEDS_PER_SEARCH && chars + size <= MEMBER_EMBED_CHARS;
    if (open) {
      expanded.push(...documents);
      chars += size;
      continue;
    }
    const pick = pickMember(q, tagged, tag);
    if (pick !== undefined) found.push({ uuid: pick.uuid, similarity, own: false });
  }
  if (expanded.length > 0) {
    let vectors: number[][];
    try {
      vectors = await bindings.embedder.embed(expanded.map((e) => e.document));
    } catch (error) {
      throw new BindingError("section member ranking", error);
    }
    expanded.forEach((e, i) => {
      const similarity = cosine(queryVector, vectors[i]);
      if (similarity > 0) found.push({ uuid: e.block.uuid, similarity, own: true });
    });
  }
  found.sort((a, b) => b.similarity - a.similarity);
  const seen = new Set<string>();
  return found.filter((h) => !seen.has(h.uuid) && seen.add(h.uuid));
}

/** A memory-mode hit's factors as reported: relevance at 5 dp, the factors at 3 dp, and the raw signal. */
function memoryFields(hit: MemoryFactors & { relevance: number }, signal: RankingSignal | undefined) {
  return {
    relevance: Number(hit.relevance.toFixed(5)),
    recency: Number(hit.recency.toFixed(3)),
    importance: Number(hit.importance.toFixed(3)),
    "updated-at": signal?.updatedAt == null ? null : new Date(signal.updatedAt).toISOString(),
    "reference-count": signal?.referenceCount ?? 0,
    "demoted-by": hit.demotedBy,
  };
}

/** `semantic_search` and `semantic_index_status`; registered only when semantic search is configured. */
export function registerSemanticTools(
  server: McpServer,
  deps: HybridSearchDeps,
  onSuccess: OnSuccess,
): void {
  const graph = z.string().regex(new RegExp(ALIAS_PATTERN)).describe(GRAPH_PARAM_DESCRIPTION);

  server.registerTool(
    "semantic_search",
    {
      description: SEMANTIC_SEARCH_DESCRIPTION,
      inputSchema: z.object({
        graph,
        q: z.string().min(1).max(500).describe("What to look for, in plain words"),
        limit: z.number().int().min(1).max(50).default(10).describe("Results to return (1-50, default 10)"),
        tag: z.string().min(1).optional().describe("Only indexed blocks with this tag (on the block, an ancestor or its page)"),
        min_similarity: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe(
            "Drop meaning matches whose cosine similarity is below this (0 to 1, no default). Title-only matches are kept. The response then says how many were dropped in below-min-similarity",
          ),
        rank: z
          .enum(["relevance", "memory"])
          .default("relevance")
          .describe(
            "relevance (default): order by meaning and title match only. memory: multiply that by recency and importance, for the current state of something",
          ),
        half_life_days: z
          .number()
          .int()
          .min(1)
          .max(3650)
          .optional()
          .describe('rank "memory" only: age in days at which recency halves (1-3650, default 90)'),
        demote_tags: z
          .array(z.string().min(1))
          .max(10)
          .optional()
          .describe('rank "memory" only: halve the importance of indexed hits with any of these tags (on the block, an ancestor or its page), case-insensitive; up to 10'),
        demote_property: z
          .object({
            property: z.string().min(1).describe("Property ident, e.g. user.property/project-status"),
            values: z.array(z.string().min(1)).min(1).max(10).describe("Value titles that demote, case-insensitive (1-10)"),
          })
          .optional()
          .describe('rank "memory" only: halve the importance of hits whose value of this property (on the block, else its page) is one of these titles'),
        updated_after: z
          .string()
          .optional()
          .describe(
            "Drop hits last updated before this, or with no known updated-at, before ranking: YYYY-MM-DD (midnight UTC) or a full ISO date-time with seconds and Z or an offset. Either rank. The response then says how many it dropped in before-updated-after",
          ),
      }),
      annotations: annotationsFor("semantic_search"),
    },
    (args) =>
      runTool("semantic_search", args.graph, async () => {
        try {
          const result = await hybridSearch(deps, args);
          onSuccess("semantic_search", args.graph);
          return textResult(JSON.stringify(result, null, 2));
        } catch (error) {
          if (error instanceof BindingError) throw new ToolError(error.message, "binding-error");
          throw error;
        }
      }),
  );

  server.registerTool(
    "semantic_index_status",
    {
      description: SEMANTIC_INDEX_STATUS_DESCRIPTION,
      inputSchema: z.object({ graph }),
      annotations: annotationsFor("semantic_index_status"),
    },
    (args) =>
      runTool("semantic_index_status", args.graph, async () => {
        const resolved = await resolveGraph(deps.access, args.graph, false);
        const [state, counts, sections, storedVectors, info] = await Promise.all([
          deps.store.state(resolved.graphId),
          deps.store.counts(resolved.graphId),
          deps.store.sectionCounts(resolved.graphId),
          deps.store.vectorTotal(),
          deps.bindings.index.describe(),
        ]);
        const listing = state?.cursor ? (state.t === null ? "full" : "changes") : null;
        const fields = statusFields(state, counts);
        const status = {
          graph: args.graph,
          status: fields.status,
          "indexed-blocks": fields["indexed-blocks"],
          "indexed-sections": sections.vectors,
          // sectionCounts stops at PENDING_PAGES_SHOWN + 1 rows, so one more than shown means "more than".
          "pending-pages": sections.pending > PENDING_PAGES_SHOWN ? `more than ${PENDING_PAGES_SHOWN}` : sections.pending,
          "refused-pages": sections.refused,
          ...(sections.refusedPage === null
            ? {}
            : { "refused-page": { "page-id": sections.refusedPage.pageUuid, reason: `${sections.refusedPage.reason}. ${REFUSED_PAGE_FIX}` } }),
          "listing-in-progress": listing,
          "indexed-at": fields["indexed-at"],
          error: fields.error,
          index: {
            model: EMBEDDING_MODEL,
            dimensions: info.dimensions,
            "expected-dimensions": DIMENSIONS,
            vectors: info.vectorCount,
            "stored-blocks": counts.total,
            "stored-vectors": storedVectors,
            "max-vectors": deps.bindings.maxVectors,
            "daily-section-blocks": deps.bindings.dailySectionBlocks,
          },
        };
        return textResult(JSON.stringify(status, null, 2));
      }),
  );
}
