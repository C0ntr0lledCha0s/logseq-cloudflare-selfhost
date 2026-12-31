import { ConfigError } from "../config";

/** The embedding model. Changing it (or its dimensions) needs a new Vectorize index and a full rebuild. */
export const EMBEDDING_MODEL = "@cf/baai/bge-small-en-v1.5";
export const DIMENSIONS = 384;
/** Blocks per feed page, and so per embedding call. */
export const PAGE_SIZE = 50;
/** Feed pages per cron run across all graphs: keeps a run inside Workers Free's CPU and subrequest limits. */
export const PAGES_PER_RUN = 2;
/** How long a run holds a graph. Shorter than the one-minute cron, so a finished run never blocks the next. */
export const LEASE_MS = 50_000;
/** Dirty pages one run's section step takes per graph: bounds its D1 reads (each page's rows and sections). */
export const SECTION_PAGES_PER_RUN = 10;
/** Chunks one run's section step embeds, in one Workers AI call; a page that would cross it waits for the next run, whole. */
export const SECTION_EMBEDS_PER_RUN = 50;
/**
 * Chunks embedded per UTC day across all graphs (at most about 2,760 neurons of the 10k daily allowance).
 * Search-time member embeddings (MEMBER_EMBEDS_PER_SEARCH) are not counted here: up to about 9 neurons a
 * search, about 460 at 50 searches a day (spec 2026-12-03 section 5.3).
 */
export const DAILY_EMBED_CHUNKS = 4_000;
/**
 * Block rows the section step writes a UTC day across graphs: a block's section id set, or its retired
 * block vector's row deleted. Each costs 2 to 3 D1 rows written with its indexes, so a rebuilt block
 * costs 4 to 5 and a day's section writes stay near 20k of the Free plan's 100k (LC-146: migration 0010
 * alone writes about 53k, and an unbounded rebuild of 10.6k blocks added as much again in the same
 * day). This is the default: connector.semanticSearch.dailySectionBlocks in config/settings.json
 * overrides it (SEMANTIC_DAILY_SECTION_BLOCKS), and 0 there pauses section writes. A page that alone
 * writes more than the budget is taken as the day's first, so no budget above 0 holds a page for ever.
 */
export const DAILY_SECTION_BLOCKS = 4_000;
/** Pages with more indexed blocks than this are refused rather than sectioned (shared with the section builder). */
export { SECTION_PAGE_ROWS } from "./sections";
/** Pending pages `sectionCounts` counts exactly; past it the count reads one more (shown as "more than 100"), so the read stops at 101 rows. */
export const PENDING_PAGES_SHOWN = 100;
/** Ids Vectorize takes in one deleteByIds call ("too many ids in payload; max id count is 100"). */
export const VECTORIZE_DELETE_IDS = 100;
/** Vectors of disconnected graphs deleted per run. */
export const ORPHAN_BATCH = 500;
/** Nearest neighbours fetched per query (Vectorize allows 100 without values or metadata). */
export const SEMANTIC_TOP_K = 50;
/**
 * Members one search re-ranks: the blocks of its nearest sections, whole sections in vector order, are
 * embedded in one call (each as its block document) and ranked by their own similarity, up to this many
 * blocks and MEMBER_EMBED_CHARS characters (about 5,000 tokens, under 10 neurons). Sections past it keep
 * one hit, `pickMember`'s, at the section's similarity. Every search pays this call, and the daily budget
 * (DAILY_EMBED_CHUNKS) does not count it.
 */
export const MEMBER_EMBEDS_PER_SEARCH = 50;
export const MEMBER_EMBED_CHARS = 20_000;
/** suggest_links' `related: true`: pages returned, characters of the draft embedded, and vectors queried. */
export const RELATED_LIMIT = 5;
export const RELATED_TEXT_CHARS = 2_000;
export const RELATED_TOP_K = 20;
/** Keyword results fetched per query. */
export const KEYWORD_LIMIT = 50;
/** Content words a query needs before the ranking rules for multi-word questions apply. */
export const RANKED_QUERY_WORDS = 3;
/** Blocks of this many words or fewer are "short" for multi-word questions. */
export const SHORT_BLOCK_WORDS = 2;
/** A short block's similarity is multiplied by this, for ordering only, in a multi-word question's semantic list. */
export const SHORT_BLOCK_WEIGHT = 0.75;
/** Distinctive terms the keyword leg searches for a multi-word question. */
export const KEYWORD_TERMS = 3;
/** Keyword results fetched per distinctive term; the merged list is capped at `KEYWORD_LIMIT`. */
export const KEYWORD_TERM_LIMIT = 20;
/** A term search's hit joins the keyword list only when this many of the terms found it; one word of a question matches too many unrelated titles. */
export const KEYWORD_TERM_MATCHES = 2;

// Memory ranking (design 2026-11-08, section 3.4). RRF scores are compressed (rank 1 against rank 50
// in one leg is 1.8x), so these bound the factors to 0.5 to 1 (recency) and 0.5 to 1.5 (importance).
/** Recency never falls below this, so an old hit found by both legs still ties a fresh rank-1 one-leg hit. */
export const RECENCY_FLOOR = 0.5;
/** Importance gained per doubling of (1 + reference count): 3 references give 1.2, 7 give 1.3. */
export const REF_WEIGHT = 0.1;
/** Importance from references stops here (reached at 31 references). */
export const IMPORTANCE_MAX = 1.5;
/** Importance is multiplied by this once when any demotion rule matches, however many do. */
export const DEMOTE_WEIGHT = 0.5;
/** Age, in days, at which recency halves when `half_life_days` is not given. */
export const DEFAULT_HALF_LIFE_DAYS = 90;
/** Uuids sent in the one signals call per query: the server's `getBlocks` batch limit. */
export const SIGNALS_LIMIT = 100;
/** The signals view's `reference-count` stops here (patch 0035's `reference-count-cap`). */
export const REFERENCE_COUNT_CAP = 1000;

/** Turns texts into vectors of `DIMENSIONS` numbers, one per text, in order. */
export interface Embedder {
  embed(texts: string[]): Promise<number[][]>;
}

/** The part of the Vectorize binding the connector uses. */
export type VectorIndex = Pick<Vectorize, "describe" | "query" | "upsert" | "deleteByIds">;

export interface SemanticBindings {
  embedder: Embedder;
  index: VectorIndex;
  maxVectors: number;
  /** Block rows the section step may write a UTC day across graphs; 0 pauses it. */
  dailySectionBlocks: number;
}

const POSITIVE_INTEGER = /^[1-9][0-9]*$/;

/** Workers AI as an `Embedder`. Throws unless the model returns one vector of the right size per text. */
export function workersAiEmbedder(ai: Ai): Embedder {
  return {
    async embed(texts) {
      const output = (await ai.run(EMBEDDING_MODEL, { text: texts })) as { data?: unknown };
      const data = output.data;
      if (
        !Array.isArray(data) ||
        data.length !== texts.length ||
        !data.every((v) => Array.isArray(v) && v.length === DIMENSIONS)
      ) {
        throw new Error(`${EMBEDDING_MODEL} returned an unexpected shape`);
      }
      return data as number[][];
    },
  };
}

/**
 * Semantic search's bindings, or null when it is off (none of AI, VECTORIZE and
 * SEMANTIC_MAX_VECTORS set). Throws `ConfigError` when only some are set, or the cap or the optional
 * SEMANTIC_DAILY_SECTION_BLOCKS is malformed,
 * so a half-rendered deploy fails closed like a missing secret.
 */
export function semanticBindings(env: Env): SemanticBindings | null {
  const present = [env.AI, env.VECTORIZE, env.SEMANTIC_MAX_VECTORS].filter((v) => v !== undefined).length;
  if (present === 0) return null;
  if (present !== 3 || !env.AI || !env.VECTORIZE || env.SEMANTIC_MAX_VECTORS === undefined) {
    throw new ConfigError("semantic search needs AI, VECTORIZE and SEMANTIC_MAX_VECTORS together");
  }
  if (!POSITIVE_INTEGER.test(env.SEMANTIC_MAX_VECTORS)) {
    throw new ConfigError("SEMANTIC_MAX_VECTORS must be a positive integer");
  }
  const daily = env.SEMANTIC_DAILY_SECTION_BLOCKS;
  if (daily !== undefined && daily !== "0" && !POSITIVE_INTEGER.test(daily)) {
    throw new ConfigError("SEMANTIC_DAILY_SECTION_BLOCKS must be 0 (paused) or a positive integer");
  }
  return {
    embedder: workersAiEmbedder(env.AI),
    index: env.VECTORIZE,
    maxVectors: Number(env.SEMANTIC_MAX_VECTORS),
    dailySectionBlocks: daily === undefined ? DAILY_SECTION_BLOCKS : Number(daily),
  };
}
