import { connectorHostname } from "../config";
import type { GraphStore } from "../graphs";
import { SyncError, SyncStoppedError, syncFetch } from "../sync";
import {
  DAILY_EMBED_CHUNKS,
  DIMENSIONS,
  LEASE_MS,
  ORPHAN_BATCH,
  VECTORIZE_DELETE_IDS,
  PAGES_PER_RUN,
  PAGE_SIZE,
  SECTION_EMBEDS_PER_RUN,
  SECTION_PAGES_PER_RUN,
  SECTION_PAGE_ROWS,
  type SemanticBindings,
} from "./config";
import { type BlockDocument, type FeedPage, chunkHash, parseFeedPage, sectionVectorId, toDocument } from "./document";
import { wordCount } from "./ranking";
import { buildSections } from "./sections";
import { type IndexState, ORPHANED_ERROR, type PageRefusal, type SectionCommit, type SemanticStore, type StoredBlock, type StoredSection } from "./store";

// The cron indexer (design 2026-11-04 §4 and §6; sections: spec 2026-12-03 §3.3 and §3.4). Each run
// deletes vectors of disconnected graphs, then reads at most PAGES_PER_RUN pages of the sync server's
// listBlockChanges feed across the connected graphs, least recently visited first. The feed step
// embeds nothing: it stores block rows and marks their pages dirty. After a graph's feed pages, once
// its full listing has completed, the section step rebuilds up to SECTION_PAGES_PER_RUN dirty pages'
// sections and embeds the chunks whose text changed. Every Vectorize write comes before the D1 batch
// that records it, so a failure part-way leaves D1 where it was and the work is repeated; stored
// hashes make the repeat embed nothing it already has.

/** The section step's error while the day's chunks are spent; it clears on the first run it doesn't block. */
export const DAILY_BUDGET_ERROR = "daily embedding budget reached; continues after 00:00 UTC";
/** The section step's error once the day's block rows are written (`bindings.dailySectionBlocks`). */
export const DAILY_BLOCKS_ERROR = "daily section write budget reached; continues after 00:00 UTC";
/** The section step's error while that budget is 0. */
export const SECTIONS_PAUSED_ERROR =
  "section writes are paused: connector.semanticSearch.dailySectionBlocks is 0; set it above 0 and deploy to carry on (README 11.11)";

/** How long a graph's section step waits after it failed with its sections already embedded. */
export const SECTION_RETRY_MS = 60 * 60 * 1000;
const SECTION_FAILED = /^section step failed after embedding \d+ sections; retries after (\S+): /;

/**
 * The section step's error when a write failed after Workers AI had embedded its chunks (the Vectorize
 * upsert or delete, or the D1 commit). The embeds are paid for and nothing is stored, so a retry every
 * minute spent the whole day's neurons on the same pages (LC-146, 2026-12-19 to 21). The error carries
 * its own retry time, and the step does nothing for the graph until then.
 */
export function sectionFailedError(embedded: number, retryAt: number, cause: string): string {
  return `section step failed after embedding ${embedded} sections; retries after ${new Date(retryAt).toISOString()}: ${cause}`;
}

/** When a state held by `sectionFailedError` may run its section step again, or null for any other state. */
export function sectionRetryAt(state: Pick<IndexState, "status" | "error">): number | null {
  const at = state.status === "error" && state.error !== null ? SECTION_FAILED.exec(state.error)?.[1] : undefined;
  return at === undefined ? null : Date.parse(at);
}

/** A write that failed after the step's chunks were embedded. */
export class AfterEmbedError extends Error {
  constructor(
    readonly embedded: number,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "AfterEmbedError";
  }
}

/** A failed Workers AI, Vectorize or section-commit call: recorded on the graph and retried by the next run. */
export class BindingError extends Error {
  constructor(what: string, cause: unknown) {
    super(`${what} failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = "BindingError";
  }
}

async function binding<T>(what: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new BindingError(what, error);
  }
}

export interface IndexerDeps {
  env: Env;
  graphs: GraphStore;
  store: SemanticStore;
  bindings: SemanticBindings;
  now?: () => number;
}

export interface GraphRunReport {
  alias: string;
  status: IndexState["status"] | "leased" | "rate-limited";
  pages: number;
  /** Chunks embedded by the section step. */
  embedded: number;
  /** Block rows the feed step deleted (private, removed or out of range). */
  deleted: number;
  /** Pages whose sections the section step built. */
  sections: number;
  /** Pages the section step refused (over SECTION_PAGE_ROWS rows). */
  refused: number;
}

export interface RunReport {
  orphansDeleted: number;
  graphs: GraphRunReport[];
}

async function fetchFeed(env: Env, pat: string, state: IndexState): Promise<FeedPage> {
  const query: Record<string, string | number> = { limit: PAGE_SIZE };
  if (state.cursor !== null) query.cursor = state.cursor;
  if (state.t !== null) {
    if (state.epoch === null) throw new Error("index state has a position without an epoch");
    query.since = state.t;
    query.epoch = state.epoch;
  }
  const response = await syncFetch(env, pat, {
    method: "GET",
    path: `/api/v1/graphs/${encodeURIComponent(state.graphId)}/block-changes`,
    query,
  });
  return parseFeedPage(await response.json());
}

/** The state a graph restarts from: a full listing on the next page. */
function restart(state: IndexState): IndexState {
  return { ...state, epoch: null, t: null, pendingT: null, cursor: null, lastUuid: null, status: "building", error: null };
}

function sameState(a: IndexState, b: IndexState): boolean {
  return (
    a.epoch === b.epoch &&
    a.t === b.t &&
    a.pendingT === b.pendingT &&
    a.cursor === b.cursor &&
    a.lastUuid === b.lastUuid &&
    a.status === b.status &&
    a.error === b.error
  );
}

interface PageResult {
  state: IndexState;
  deleted: number;
  /** No further page is due this run: the listing finished. */
  done: boolean;
}

interface SectionResult {
  state: IndexState;
  embedded: number;
  sections: number;
  refused: number;
}

/** A state the section step set that a feed page carries over: `full`, a daily budget's error, or a failure waiting for its retry time. */
function heldBySectionStep(state: IndexState): boolean {
  return sectionRetryAt(state) !== null || state.status === "full" || (state.status === "building" && (state.error === DAILY_BUDGET_ERROR || state.error === DAILY_BLOCKS_ERROR || state.error === SECTIONS_PAUSED_ERROR));
}

/**
 * "page has more than 3,000 indexed blocks; the limit is 3,000" (spec 3.4). The page's rows are read
 * only up to one past the limit, so the reason gives no exact count.
 */
const REFUSED_REASON = `page has more than ${SECTION_PAGE_ROWS.toLocaleString("en-US")} indexed blocks; the limit is ${SECTION_PAGE_ROWS.toLocaleString("en-US")}`;

class Run {
  private dimensionsChecked = false;

  constructor(private readonly deps: IndexerDeps) {}

  private get index() {
    return this.deps.bindings.index;
  }

  /** Throws (a deploy error, not a graph's) when the bound index was created with other dimensions. */
  private async checkDimensions(): Promise<void> {
    if (this.dimensionsChecked) return;
    const info = await binding("Vectorize describe", () => this.index.describe());
    if (info.dimensions !== DIMENSIONS) {
      throw new Error(`the Vectorize index has ${info.dimensions} dimensions; semantic search needs ${DIMENSIONS}`);
    }
    this.dimensionsChecked = true;
  }

  /**
   * Deletes vectors in calls of at most VECTORIZE_DELETE_IDS ids, in order. A failed call leaves the
   * earlier ones deleted, which every caller already allows for: a deleted vector whose row is still
   * stored is deleted again on the retry, and deleting an id that is gone is not an error.
   */
  private async deleteVectorIds(ids: string[]): Promise<void> {
    for (let i = 0; i < ids.length; i += VECTORIZE_DELETE_IDS) {
      const slice = ids.slice(i, i + VECTORIZE_DELETE_IDS);
      await binding(`Vectorize delete of ${slice.length} ids`, () => this.index.deleteByIds(slice));
    }
  }

  async deleteOrphans(): Promise<number> {
    const ids = await this.deps.store.orphans(ORPHAN_BATCH);
    if (ids.length === 0) return 0;
    await this.checkDimensions();
    await this.deleteVectorIds(ids);
    await this.deps.store.deleteVectors(ids);
    return ids.length;
  }

  async page(pat: string, state: IndexState): Promise<PageResult> {
    const { store, env } = this.deps;
    const full = state.t === null;
    const first = state.cursor === null;
    const page = await fetchFeed(env, pat, state);
    if (!full && page.epoch !== state.epoch) throw new Error("listBlockChanges answered another epoch without 410");
    if (page.nextCursor !== null && page.blocks.length === 0 && full) {
      throw new Error("listBlockChanges returned an empty page with a cursor");
    }

    const docs = await Promise.all(page.blocks.map((b) => toDocument(state.graphId, b)));
    const lastUuid = page.blocks.length > 0 ? page.blocks[page.blocks.length - 1].uuid : null;
    // A full listing is in UUID order, so this page covers (previous page's last UUID, this page's
    // last UUID], or everything after it on the last page. Stored rows in that range that the page
    // didn't list are gone from the graph.
    const range = full ? { lo: first ? null : state.lastUuid, hi: page.nextCursor === null ? null : lastUuid } : null;
    const { rows, inRange } = await store.lookup(
      state.graphId,
      [...docs.map((d) => d.uuid), ...page.removed],
      range,
    );
    const stored = new Map<string, StoredBlock>([...rows, ...inRange].map((r) => [r.uuid, r]));
    // Block vectors still in Vectorize from before migration 0010: primary-key reads, one per row.
    const retired = new Set(stored.size > 0 ? await store.retiredIn(state.graphId, [...stored.values()].map((r) => r.vectorId)) : []);
    const kept = docs.filter((d) => !d.private);
    const listed = new Set(kept.map((d) => d.uuid));
    const deleted = new Map<string, StoredBlock>();
    for (const uuid of [...docs.filter((d) => d.private).map((d) => d.uuid), ...page.removed]) {
      const row = stored.get(uuid);
      if (row) deleted.set(row.uuid, row);
    }
    for (const row of inRange) if (!listed.has(row.uuid)) deleted.set(row.uuid, row);
    // A changed document rewrites the row and dirties its page; a change of tags or page alone only
    // rewrites the row (tags are not in section text; a move dirties both pages below, and the commit
    // clears a moved row's section id, which names a section of the page it left).
    const changed: BlockDocument[] = kept.filter((d) => stored.get(d.uuid)?.hash !== d.hash);
    const relabelled = kept.filter((d) => {
      const row = stored.get(d.uuid);
      return row !== undefined && row.hash === d.hash && (row.pageId !== d.pageId || row.tags.join("\n") !== d.tags.join("\n"));
    });
    const dirty = new Set<string>();
    // Pages a row left (moved away or deleted): only these can fall back under SECTION_PAGE_ROWS, so
    // only these lift a refusal.
    const shrunk = new Set<string>();
    const moved: string[] = [];
    for (const d of changed) dirty.add(d.pageId);
    for (const d of kept) {
      const row = stored.get(d.uuid);
      if (row !== undefined && row.pageId !== d.pageId) {
        dirty.add(row.pageId).add(d.pageId);
        shrunk.add(row.pageId);
        moved.push(d.uuid);
      }
    }
    for (const row of deleted.values()) {
      dirty.add(row.pageId);
      shrunk.add(row.pageId);
    }
    // Every page holding a retired block vector is rebuilt once, which deletes those vectors.
    for (const row of stored.values()) if (retired.has(row.vectorId) && !deleted.has(row.uuid)) dirty.add(row.pageId);

    // Eager delete (spec 3.3): the sections and retired block vectors that held a deleted or moved
    // row's text leave Vectorize before the cursor moves past the change.
    // A moved row's old section too: the commit clears its section id, so a later delete of the row
    // (made private before the old page is rebuilt) could no longer find the section holding its text.
    const movedRows = moved.map((uuid) => stored.get(uuid)!);
    const deleteSectionIds = [
      ...new Set([...deleted.values(), ...movedRows].flatMap((r) => (r.sectionVectorId === null ? [] : [r.sectionVectorId]))),
    ];
    const deleteRetiredIds = [...deleted.values()].map((r) => r.vectorId).filter((id) => retired.has(id));
    if (deleteSectionIds.length + deleteRetiredIds.length > 0) {
      await this.checkDimensions();
      await this.deleteVectorIds([...deleteSectionIds, ...deleteRetiredIds]);
    }

    const pendingT = first ? page.t : state.pendingT;
    const finished = page.nextCursor === null;
    const next: IndexState = {
      ...state,
      epoch: full && first ? page.epoch : state.epoch,
      t: finished ? pendingT : state.t,
      pendingT: finished ? null : pendingT,
      cursor: page.nextCursor,
      lastUuid: full && !finished ? lastUuid : null,
      error: null,
    };
    if (heldBySectionStep(state)) {
      // The section step re-checks the cap and the budget after the feed pages.
      next.status = state.status;
      next.error = state.error;
    } else {
      // Ready only when the listing is complete and no page waits for its sections: none marked by
      // this page, and none already pending (one indexed EXISTS).
      const complete = next.t !== null && next.cursor === null && dirty.size === 0;
      next.status = complete && (await store.pendingReady(state.graphId)) ? "ready" : "building";
    }
    const upserts = [...changed, ...relabelled];
    if (upserts.length > 0 || deleted.size > 0 || dirty.size > 0 || !sameState(state, next)) {
      next.indexedAt = new Date(this.now()).toISOString();
      await store.commit({
        upserts,
        deleteVectorIds: [...deleted.values()].map((r) => r.vectorId),
        dirty: [...dirty],
        shrunk: [...shrunk],
        moved,
        deleteSectionIds,
        deleteRetiredIds,
        state: next,
      });
    }
    return { state: next, deleted: deleted.size, done: finished };
  }

  /**
   * The section step for one graph (spec 3.4): up to SECTION_PAGES_PER_RUN dirty pages, each rebuilt
   * from its stored rows. A page over SECTION_PAGE_ROWS is refused; the others' changed chunks are
   * embedded in one call of at most SECTION_EMBEDS_PER_RUN, a page that would cross it waiting whole.
   * The daily embedding and block-write budgets and the vector cap stop the step. Vectorize first,
   * then one D1 batch.
   */
  async sections(state: IndexState): Promise<SectionResult> {
    const { store, bindings } = this.deps;
    const result: SectionResult = { state, embedded: 0, sections: 0, refused: 0 };
    if (state.t === null) return result;
    const retryAt = sectionRetryAt(state);
    if (retryAt !== null && this.now() < retryAt) return result;
    const graphId = state.graphId;
    const dirtyPages = await store.dirtyPages(graphId, SECTION_PAGES_PER_RUN);
    if (dirtyPages.length === 0) {
      // No unrefused dirty row is left (the read above is pendingReady's own condition).
      return this.settle(result, state.cursor === null ? "ready" : "building", null);
    }
    const day = new Date(this.now()).toISOString().slice(0, 10);
    const inputs = await store.sectionInputs(graphId, dirtyPages, day);

    interface Taken {
      commit: SectionCommit;
      chunks: { vectorId: string; text: string }[];
    }
    const taken: Taken[] = [];
    const refusals: PageRefusal[] = [];
    let total = inputs.vectorTotal;
    let embeds = 0;
    let blocks = 0;
    let stop: "budget" | "blocks" | "embeds" | null = null;
    // The first page skipped because it would pass the cap. Later pages are still taken, since one
    // that deletes retired vectors or drops ordinals frees room (it would otherwise wait behind it).
    let fullError: string | null = null;
    for (const { pageUuid, rows, sections } of inputs.pages) {
      const retiredIds = rows.filter((r) => r.retired).map((r) => r.vectorId);
      if (rows.length > SECTION_PAGE_ROWS) {
        // Every retired vector of the page, not only those among the SECTION_PAGE_ROWS + 1 rows read.
        const allRetired = await store.pageRetired(graphId, pageUuid);
        refusals.push({ graphId, pageUuid, reason: REFUSED_REASON, deleteIds: [...sections.map((x) => x.vectorId), ...allRetired] });
        total -= sections.length + allRetired.length;
        continue;
      }
      const chunks = rows.length === 0 ? [] : buildSections(rows[0].pageTitle, rows);
      const byOrdinal = new Map<number, StoredSection>(sections.map((x) => [x.ordinal, x]));
      const textOf = new Map(rows.map((r) => [r.uuid, r.text]));
      const built = await Promise.all(
        chunks.map(async (c) => ({ c, hash: await chunkHash(c.text), vectorId: await sectionVectorId(graphId, pageUuid, c.ordinal) })),
      );
      const changed = built.filter((b) => byOrdinal.get(b.c.ordinal)?.hash !== b.hash);
      // An unchanged chunk whose members did change (a top-level block with the same text as another
      // joined or left it, so the text did not change): its members and counts are written, not
      // embedded. A member left when the count changed, and joined when its section id is another's or
      // null; the words follow the members, since the text is unchanged.
      const sectionOf = new Map(rows.map((r) => [r.uuid, r.sectionVectorId]));
      const wordsOf = (c: (typeof built)[number]["c"]) => c.members.reduce((n, uuid) => n + wordCount(textOf.get(uuid) ?? ""), 0);
      const restamped = built.filter((b) => {
        const stored = byOrdinal.get(b.c.ordinal);
        if (stored === undefined || stored.hash !== b.hash) return false;
        return stored.members !== b.c.members.length || b.c.members.some((uuid) => sectionOf.get(uuid) !== b.vectorId);
      });
      if (taken.length > 0 && embeds + changed.length > SECTION_EMBEDS_PER_RUN) {
        stop = "embeds";
        break;
      }
      if (changed.length > 0 && inputs.embedsToday + embeds + changed.length > DAILY_EMBED_CHUNKS) {
        stop = "budget";
        break;
      }
      // The block rows this page writes: each member whose section id changes, and each retired row
      // deleted. A page with none (an edit inside a built section) is never held by the write budget.
      const pageBlocks =
        retiredIds.length +
        [...changed, ...restamped].reduce((n, b) => n + b.c.members.filter((uuid) => sectionOf.get(uuid) !== b.vectorId).length, 0);
      // The day's first page is taken even when it alone passes the budget (a 3,000-row page being
      // rebuilt writes up to 6,000), or it would wait for ever. A budget of 0 takes none.
      const written = inputs.blocksToday + blocks;
      const budget = bindings.dailySectionBlocks;
      if (pageBlocks > 0 && (budget === 0 || (written > 0 && written + pageBlocks > budget))) {
        stop = "blocks";
        break;
      }
      const dropped = sections.filter((x) => x.ordinal >= chunks.length).map((x) => x.vectorId);
      const added = changed.filter((b) => !byOrdinal.has(b.c.ordinal)).length;
      const removed = dropped.length + retiredIds.length;
      if (added > removed && total + added - removed > bindings.maxVectors) {
        fullError ??= `index is full: ${total} of ${bindings.maxVectors} vectors stored and this page adds ${added}; raise connector.semanticSearch.maxVectors (README 11.11)`;
        continue;
      }
      total += added - removed;
      embeds += changed.length;
      blocks += pageBlocks;
      taken.push({
        chunks: changed.map((b) => ({ vectorId: b.vectorId, text: b.c.text })),
        commit: {
          graphId,
          pageUuid,
          upserts: [...changed, ...restamped].map((b) => ({
            vectorId: b.vectorId,
            ordinal: b.c.ordinal,
            hash: b.hash,
            members: b.c.members.length,
            words: wordsOf(b.c),
          })),
          deleteSectionIds: dropped,
          members: [...changed, ...restamped].map((b) => ({ sectionVectorId: b.vectorId, uuids: b.c.members })),
          deleteRetiredIds: retiredIds,
          day,
          embedded: changed.length,
          blocks: pageBlocks,
        },
      });
    }

    const chunks = taken.flatMap((t) => t.chunks);
    const deleteIds = [
      ...taken.flatMap((t) => [...t.commit.deleteSectionIds, ...t.commit.deleteRetiredIds]),
      ...refusals.flatMap((r) => r.deleteIds),
    ];
    if (chunks.length + deleteIds.length > 0) await this.checkDimensions();
    const vectors: number[][] = [];
    if (chunks.length > 0) {
      // A page with more changed chunks than one call takes is taken alone, in calls of the limit.
      for (let i = 0; i < chunks.length; i += SECTION_EMBEDS_PER_RUN) {
        const slice = chunks.slice(i, i + SECTION_EMBEDS_PER_RUN).map((c) => c.text);
        vectors.push(...(await binding("Workers AI embedding", () => bindings.embedder.embed(slice))));
      }
    }
    try {
      if (chunks.length > 0) {
        await binding(`Vectorize upsert of ${chunks.length} vectors`, () =>
          this.index.upsert(chunks.map((c, i) => ({ id: c.vectorId, values: vectors[i], namespace: graphId }))),
        );
      }
      await this.deleteVectorIds(deleteIds);
      // A D1 failure here used to leave the cron run by throwing, with nothing recorded on the graph.
      await binding(`D1 section commit of ${taken.length} pages`, () => store.commitSectionStep(taken.map((t) => t.commit), refusals));
    } catch (error) {
      if (chunks.length > 0) throw new AfterEmbedError(chunks.length, error);
      throw error;
    }
    result.embedded = chunks.length;
    result.sections = taken.length;
    result.refused = refusals.length;
    if (stop === "budget") return this.settle(result, "building", DAILY_BUDGET_ERROR);
    if (stop === "blocks") return this.settle(result, "building", bindings.dailySectionBlocks === 0 ? SECTIONS_PAUSED_ERROR : DAILY_BLOCKS_ERROR);
    if (fullError !== null) return this.settle(result, "full", fullError);
    const ready = state.cursor === null && (await store.pendingReady(graphId));
    return this.settle(result, ready ? "ready" : "building", null);
  }

  /** The section step's outcome as the graph's state, saved only when it changed. */
  private async settle(result: SectionResult, status: IndexState["status"], error: string | null): Promise<SectionResult> {
    const next: IndexState = { ...result.state, status, error };
    if (!sameState(result.state, next)) {
      if (result.embedded + result.sections + result.refused > 0) next.indexedAt = new Date(this.now()).toISOString();
      await this.deps.store.save(next);
    }
    return { ...result, state: next };
  }

  now(): number {
    return (this.deps.now ?? Date.now)();
  }
}

function syncErrorState(state: IndexState, error: SyncError, alias: string, env: Env): IndexState | "rate-limited" {
  if (error.status === 409) return { ...state, status: "skipped-e2ee", error: "end-to-end encrypted graphs are not indexed" };
  if (error.status === 429) return "rate-limited";
  if (error.status === 401 || error.status === 403) {
    return {
      ...state,
      status: "error",
      error: `token for graph '${alias}' expired or lacks permission — reconnect it at https://${connectorHostname(env)}/graphs`,
    };
  }
  return { ...state, status: "error", error: `sync server error (HTTP ${error.status}): ${error.message}` };
}

/**
 * A graph's state after a failed feed page or section step, or "rate-limited". Throws the error again
 * when it is not one a graph records (a deploy or programmer error).
 */
function failedState(state: IndexState, error: unknown, alias: string, env: Env): IndexState | "rate-limited" {
  if (error instanceof SyncError && error.status === 410) return restart(state);
  if (error instanceof SyncError) return syncErrorState(state, error, alias, env);
  if (error instanceof BindingError || error instanceof SyncStoppedError) {
    // A failed binding call, or a sync request the server never answered (stopped or reset):
    // record it on this graph, which the next run retries, and go on to the next graph.
    return { ...state, status: "error", error: error.message };
  }
  throw error;
}

/** One cron run. Throws only for deploy or programmer errors; a graph's own failure is recorded on it. */
export async function runIndexer(deps: IndexerDeps): Promise<RunReport> {
  const run = new Run(deps);
  const report: RunReport = { orphansDeleted: await run.deleteOrphans(), graphs: [] };
  const leases = new Map((await deps.store.states()).map((s) => [s.graphId, s.leaseUntil]));
  const graphs = (await deps.graphs.list()).sort(
    (a, b) => (leases.get(a.graphId) ?? 0) - (leases.get(b.graphId) ?? 0),
  );
  let pagesLeft = PAGES_PER_RUN;
  for (const graph of graphs) {
    if (pagesLeft === 0) break;
    const started = Date.now();
    const now = run.now();
    const result: GraphRunReport = { alias: graph.alias, status: "leased", pages: 0, embedded: 0, deleted: 0, sections: 0, refused: 0 };
    report.graphs.push(result);
    let state = await deps.store.lease(graph.graphId, now, now + LEASE_MS);
    if (state === null) continue;
    if (state.error === ORPHANED_ERROR) {
      // Connected again while its old rows are still being deleted: indexed once they are gone.
      result.status = state.status;
      continue;
    }
    const resolved = await deps.graphs.resolve(graph.alias);
    if (resolved === null) continue; // disconnected since the list; its rows go as orphans
    while (pagesLeft > 0) {
      pagesLeft -= 1;
      result.pages += 1;
      try {
        const page = await run.page(resolved.pat, state);
        state = page.state;
        result.deleted += page.deleted;
        if (page.done) break;
      } catch (error) {
        const next = failedState(state, error, graph.alias, deps.env);
        if (next === "rate-limited") {
          result.status = "rate-limited";
          break;
        }
        if (!sameState(state, next)) await deps.store.save(next);
        state = next;
        if (next.status !== "building") break;
      }
    }
    // The section step (it does nothing before the full listing completes), unless a feed failure
    // stopped the graph.
    const stopped = (state.status === "error" && sectionRetryAt(state) === null) || state.status === "skipped-e2ee";
    if (result.status !== "rate-limited" && !stopped) {
      try {
        const step = await run.sections(state);
        state = step.state;
        result.embedded += step.embedded;
        result.sections += step.sections;
        result.refused += step.refused;
      } catch (error) {
        const next =
          error instanceof AfterEmbedError
            ? { ...state, status: "error" as const, error: sectionFailedError(error.embedded, run.now() + SECTION_RETRY_MS, error.message) }
            : failedState(state, error, graph.alias, deps.env);
        if (next === "rate-limited") result.status = "rate-limited";
        else {
          if (!sameState(state, next)) await deps.store.save(next);
          state = next;
        }
      }
    }
    if (result.status !== "rate-limited") result.status = state.status;
    console.log(
      `semantic index graph=${graph.alias} status=${result.status} pages=${result.pages} embedded=${result.embedded} deleted=${result.deleted} sections=${result.sections} refused=${result.refused} ms=${Date.now() - started}`,
    );
  }
  return report;
}
