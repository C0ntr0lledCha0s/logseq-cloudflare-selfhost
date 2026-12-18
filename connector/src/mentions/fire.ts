// Claude mentions, firing side (LC-144 stage 3, spec docs/superpowers/specs/2026-12-18-claude-mentions-design.md
// §3). deliverMentions is the one entry point both feeds call: the owner's wizard form now, and the
// sync server's trigger on save (stage 4) over the Mentions service binding later. It records each
// mention once in agent_mentions (migration 0009) and fires the owner's Claude Code routine with the
// block UUIDs, never graph text, so the routine reads everything through the connector.

/** At most this many mentions per call, and this many block UUIDs per routine fire. */
export const MAX_PER_CALL = 50;
export const PER_FIRE = 10;
/** How long one fire may take before its outcome counts as unknown. */
const FIRE_TIMEOUT_MS = 10_000;
/** The wait the result asks for after a 429 or 503 that names none. */
const DEFAULT_RETRY_AFTER = 60;
/** The rows the wizard lists per graph. */
export const RECENT_LIMIT = 10;

const FIRE_URL = /^https:\/\/api\.anthropic\.com\/v1\/claude_code\/routines\/trig_[A-Za-z0-9]+\/fire$/;
const FIRE_TOKEN = /^sk-ant-oat01-[A-Za-z0-9_-]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type MentionKind = "comment" | "tagged" | "task";
export interface Mention {
  blockId: string;
  kind: MentionKind;
}

/** What one delivery did, by mention. `retry-after` (seconds) is set when the routine asked to wait. */
export interface DeliveryResult {
  /** Fired now: a session started for them. */
  fired: number;
  /** Fired (or firing) before; never fired twice. */
  already: number;
  /** Refused by the routine (400, 401, 403, 404): recorded as failed. */
  failed: number;
  /** Not fired and not recorded, so a later delivery fires them. */
  deferred: number;
  /** Sent, but whether a session started is unknown (500, network error, timeout): left firing. */
  unknown: number;
  "retry-after"?: number;
  sessions: string[];
  /** Why the delivery stopped early; names a status or failure, never the URL or token. */
  error?: string;
}

/** A refused delivery: nothing was recorded and nothing fired. The message names the reason, never a secret. */
export class MentionsError extends Error {}

/** The routine's fire URL and token, or what is wrong with them (naming the variable, never its value). */
export function routineConfig(env: Env): { url: string; token: string } | { error: string } {
  const url = env.ROUTINE_FIRE_URL;
  const token = env.ROUTINE_FIRE_TOKEN;
  if (url === undefined || url === "") return { error: "ROUTINE_FIRE_URL is not set" };
  if (token === undefined || token === "") return { error: "ROUTINE_FIRE_TOKEN is not set" };
  if (!FIRE_URL.test(url)) return { error: "ROUTINE_FIRE_URL must be https://api.anthropic.com/v1/claude_code/routines/trig_…/fire" };
  if (!FIRE_TOKEN.test(token)) return { error: "ROUTINE_FIRE_TOKEN must be the routine's token (sk-ant-oat01-…)" };
  return { url, token };
}

/** The mentions as given, checked and lower-cased; any bad entry refuses the call, naming it. */
function validate(raw: unknown): Mention[] {
  if (!Array.isArray(raw)) throw new MentionsError("mentions must be a list");
  if (raw.length === 0) throw new MentionsError("mentions must hold at least one entry");
  if (raw.length > MAX_PER_CALL) throw new MentionsError(`at most ${MAX_PER_CALL} mentions per call`);
  const seen = new Map<string, number>();
  return raw.map((entry, i) => {
    if (typeof entry !== "object" || entry === null) throw new MentionsError(`mentions[${i}]: must be {blockId, kind}`);
    const { blockId, kind } = entry as Record<string, unknown>;
    const id = typeof blockId === "string" ? blockId.toLowerCase() : "";
    if (!UUID.test(id)) throw new MentionsError(`mentions[${i}]: blockId must be a UUID`);
    if (kind !== "comment" && kind !== "tagged" && kind !== "task") throw new MentionsError(`mentions[${i}]: kind must be comment, tagged or task`);
    const earlier = seen.get(id);
    if (earlier !== undefined) throw new MentionsError(`mentions[${i}]: the same block as mentions[${earlier}]`);
    seen.set(id, i);
    return { blockId: id, kind };
  });
}

/** The routine's instructions for one fire: the alias and one `kind uuid` line per mention, nothing from the graph. */
export function fireText(alias: string, mentions: Mention[]): string {
  return [
    `Logseq mentions to answer in graph ${alias}.`,
    `For each line, call get_mention with graph ${alias} and that block-id, then answer once as its reply field says and finish as its after field says.`,
    ...mentions.map((m) => `${m.kind} ${m.blockId}`),
  ].join("\n");
}

type FireOutcome =
  | { kind: "fired"; sessionId: string | null; sessionUrl: string | null }
  | { kind: "deferred"; retryAfter: number; status: number }
  | { kind: "failed"; status: number }
  | { kind: "unknown"; error: "network" | "timeout" | string; message: string };

function retryAfter(header: string | null): number {
  const seconds = header === null ? NaN : Number(header);
  return Number.isInteger(seconds) && seconds > 0 ? seconds : DEFAULT_RETRY_AFTER;
}

/** One POST to the fire endpoint, classified. Never throws; never logs the URL or token. */
async function fire(fetcher: typeof fetch, url: string, token: string, text: string, timeoutMs: number): Promise<FireOutcome> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, timeoutMs);
  });
  try {
    const response = await Promise.race([
      fetcher(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
        signal: controller.signal,
      }),
      timedOut,
    ]);
    if (response === "timeout") return { kind: "unknown", error: "timeout", message: "the fire request timed out" };
    if (response.ok) {
      const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
      return { kind: "fired", sessionId: str(body?.claude_code_session_id), sessionUrl: str(body?.claude_code_session_url) };
    }
    const status = response.status;
    if (status === 429 || status === 503) return { kind: "deferred", retryAfter: retryAfter(response.headers.get("Retry-After")), status };
    if (status === 400 || status === 401 || status === 403 || status === 404) return { kind: "failed", status };
    return { kind: "unknown", error: String(status), message: `the routine answered ${status}` };
  } catch (error) {
    const name = error instanceof Error ? error.name : typeof error;
    return { kind: "unknown", error: "network", message: `the fire request failed: ${name}` };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function inList(ids: string[]): string {
  return ids.map(() => "?").join(", ");
}

/**
 * Records and fires `mentions` for the graph `graphId`. Refuses (MentionsError, nothing recorded or
 * fired) when the graph isn't connected, its switch is off, the routine's secrets are missing or
 * malformed, or an entry is bad. Otherwise inserts each mention as `firing` (a block already recorded
 * counts as `already` and is not fired again), fires the new ones in batches of PER_FIRE and records
 * each batch's outcome; it stops at the first batch that doesn't fire, deleting the rows of the
 * batches it didn't send so a later delivery can fire them.
 *
 * D1 cost: 1 row read for the graph; per mention one INSERT (its row and index entry); per batch one
 * UPDATE or DELETE. test/mentions-fire.test.ts pins the counts.
 */
export async function deliverMentions(
  env: Env,
  graphId: string,
  raw: unknown,
  options: { now: number; fetch: typeof fetch; timeoutMs?: number },
): Promise<DeliveryResult> {
  const graph = await env.DB.prepare("SELECT alias, mentions FROM graphs WHERE graph_id = ?").bind(graphId).first<{ alias: string; mentions: number }>();
  if (!graph) throw new MentionsError(`graph ${graphId} is not connected`);
  if (graph.mentions !== 1) throw new MentionsError(`Claude mentions are off for graph '${graph.alias}'; the owner turns them on in the wizard`);
  const config = routineConfig(env);
  if ("error" in config) throw new MentionsError(config.error);
  const mentions = validate(raw);

  const inserted = await env.DB.batch(
    mentions.map((m) =>
      env.DB.prepare("INSERT INTO agent_mentions (graph_id, block_uuid, kind, state, created_at) VALUES (?, ?, ?, 'firing', ?) ON CONFLICT DO NOTHING").bind(
        graphId,
        m.blockId,
        m.kind,
        options.now,
      ),
    ),
  );
  const fresh = mentions.filter((_, i) => inserted[i].meta.changes === 1);
  const result: DeliveryResult = { fired: 0, already: mentions.length - fresh.length, failed: 0, deferred: 0, unknown: 0, sessions: [] };

  const batches: Mention[][] = [];
  for (let i = 0; i < fresh.length; i += PER_FIRE) batches.push(fresh.slice(i, i + PER_FIRE));
  for (const [index, batch] of batches.entries()) {
    const ids = batch.map((m) => m.blockId);
    const outcome = await fire(options.fetch, config.url, config.token, fireText(graph.alias, batch), options.timeoutMs ?? FIRE_TIMEOUT_MS);
    const where = `graph_id = ? AND block_uuid IN (${inList(ids)})`;
    if (outcome.kind === "fired") {
      await env.DB.prepare(`UPDATE agent_mentions SET state = 'fired', fired_at = ?, session_id = ?, session_url = ? WHERE ${where}`)
        .bind(options.now, outcome.sessionId, outcome.sessionUrl, graphId, ...ids)
        .run();
      result.fired += batch.length;
      if (outcome.sessionUrl) result.sessions.push(outcome.sessionUrl);
      continue;
    }
    // Stop: the batches not sent are forgotten so a later delivery fires them; a deferred batch with them.
    const unsent = batches.slice(index + 1).flat().map((m) => m.blockId);
    const forget = outcome.kind === "deferred" ? [...ids, ...unsent] : unsent;
    if (outcome.kind === "failed") {
      await env.DB.prepare(`UPDATE agent_mentions SET state = 'failed', error = ? WHERE ${where}`).bind(String(outcome.status), graphId, ...ids).run();
      result.failed += batch.length;
      result.error = `the routine answered ${outcome.status}`;
    } else if (outcome.kind === "unknown") {
      await env.DB.prepare(`UPDATE agent_mentions SET error = ? WHERE ${where}`).bind(outcome.error, graphId, ...ids).run();
      result.unknown += batch.length;
      result.error = outcome.message;
    } else {
      result["retry-after"] = outcome.retryAfter;
      result.error = `the routine answered ${outcome.status}`;
    }
    if (forget.length > 0) {
      await env.DB.prepare(`DELETE FROM agent_mentions WHERE graph_id = ? AND block_uuid IN (${inList(forget)})`).bind(graphId, ...forget).run();
    }
    result.deferred += forget.length;
    break;
  }
  console.log(
    `mentions graph=${graph.alias} fired=${result.fired} already=${result.already} failed=${result.failed} deferred=${result.deferred} unknown=${result.unknown}${result.error ? ` error="${result.error}"` : ""}`,
  );
  return result;
}

export interface MentionRecord {
  blockId: string;
  kind: MentionKind;
  state: "firing" | "fired" | "failed";
  createdAt: number;
  firedAt: number | null;
  sessionUrl: string | null;
  error: string | null;
}

interface MentionRow {
  block_uuid: string;
  kind: MentionKind;
  state: MentionRecord["state"];
  created_at: number;
  fired_at: number | null;
  session_url: string | null;
  error: string | null;
}

const RECORD_COLUMNS = "block_uuid, kind, state, created_at, fired_at, session_url, error";

function toRecord(row: MentionRow): MentionRecord {
  return {
    blockId: row.block_uuid,
    kind: row.kind,
    state: row.state,
    createdAt: row.created_at,
    firedAt: row.fired_at,
    sessionUrl: row.session_url,
    error: row.error,
  };
}

/** The graph's latest RECENT_LIMIT mentions, newest first (agent_mentions_recent keeps it to those rows). */
export async function recentMentions(db: D1Database, graphId: string): Promise<MentionRecord[]> {
  const { results } = await db
    .prepare(`SELECT ${RECORD_COLUMNS} FROM agent_mentions WHERE graph_id = ? ORDER BY created_at DESC LIMIT ${RECENT_LIMIT}`)
    .bind(graphId)
    .all<MentionRow>();
  return results.map(toRecord);
}

/** One block's mention record, or null when it never fired (1 row read by primary key, 0 on a miss). */
export async function mentionRecord(db: D1Database, graphId: string, blockId: string): Promise<MentionRecord | null> {
  const row = await db
    .prepare(`SELECT ${RECORD_COLUMNS} FROM agent_mentions WHERE graph_id = ? AND block_uuid = ?`)
    .bind(graphId, blockId.toLowerCase())
    .first<MentionRow>();
  return row ? toRecord(row) : null;
}
