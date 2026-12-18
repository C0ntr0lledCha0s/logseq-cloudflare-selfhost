// deliverMentions and the Mentions entrypoint (spec docs/superpowers/specs/2026-12-18-claude-mentions-design.md
// §3, plan stage 3). Real D1 with the real migrations; the routine's fire endpoint is a fetch the test
// injects, so nothing reaches Anthropic. The URL and token are dummies in the endpoint's shape.
import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { GraphStore } from "../src/graphs";
import { Mentions } from "../src/mentions/entrypoint";
import { MAX_PER_CALL, type Mention, MentionsError, deliverMentions, recentMentions, routineConfig } from "../src/mentions/fire";

const WORK_ID = "11111111-1111-1111-1111-111111111111";
const OTHER_ID = "22222222-2222-2222-2222-222222222222";
const FIRE_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_01TestRoutine/fire";
const FIRE_TOKEN = "sk-ant-oat01-dummy-test-token";
const NOW = Date.parse("2026-12-18T09:00:00.000Z");

const uuid = (n: number) => `aaaaaaaa-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const comments = (from: number, count: number): Mention[] => Array.from({ length: count }, (_, i) => ({ blockId: uuid(from + i), kind: "comment" }));

interface Fired {
  url: string;
  headers: Record<string, string>;
  body: { text: string };
}

let fired: Fired[];
let answers: (() => Promise<Response>)[];
let consoleSpies: MockInstance[];

/** The fire endpoint: records each request and answers from `answers` in turn (a 200 when they run out). */
const fireFetch: typeof fetch = async (input, init) => {
  const request = new Request(input, init);
  fired.push({ url: request.url, headers: Object.fromEntries(request.headers), body: await request.json() });
  const next = answers.shift();
  if (next) return next();
  const n = fired.length;
  return Response.json({ type: "routine_fire", claude_code_session_id: `session_${n}`, claude_code_session_url: `https://claude.ai/code/session_${n}` });
};

function routineEnv(vars: Record<string, string | undefined> = {}): Env {
  return { ...env, ROUTINE_FIRE_URL: FIRE_URL, ROUTINE_FIRE_TOKEN: FIRE_TOKEN, ...vars } as Env;
}

function deliver(mentions: unknown, e: Env = routineEnv(), graphId = WORK_ID, options: { timeoutMs?: number; db?: D1Database } = {}) {
  return deliverMentions(options.db ? ({ ...e, DB: options.db } as Env) : e, graphId, mentions, { now: NOW, fetch: fireFetch, timeoutMs: options.timeoutMs });
}

async function rows(): Promise<{ block_uuid: string; kind: string; state: string; fired_at: number | null; session_id: string | null; session_url: string | null; error: string | null }[]> {
  return (
    await env.DB.prepare("SELECT block_uuid, kind, state, fired_at, session_id, session_url, error FROM agent_mentions ORDER BY block_uuid").all<any>()
  ).results;
}

async function refused(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(MentionsError);
  return (error as Error).message;
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM graphs; DELETE FROM agent_mentions;");
  const store = new GraphStore(env.DB, env.GRAPH_TOKEN_KEY);
  await store.add({ alias: "work", graphId: WORK_ID, graphName: "Work", mode: "write", permission: "both", expiresAt: null, token: "logseq_pat_WorkToken123" });
  await store.update("work", { mentions: true });
  fired = [];
  answers = [];
  consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
});

afterEach(() => {
  for (const spy of consoleSpies) spy.mockRestore();
});

describe("migration 0009", () => {
  it("a new graph starts with mentions off, and the CHECKs refuse an unknown kind or state", async () => {
    await new GraphStore(env.DB, env.GRAPH_TOKEN_KEY).add({
      alias: "other", graphId: OTHER_ID, graphName: "Other", mode: "read", permission: "read", expiresAt: null, token: "logseq_pat_Other123",
    });
    expect((await new GraphStore(env.DB, env.GRAPH_TOKEN_KEY).get("other"))?.mentions).toBe(false);
    const insert = (kind: string, state: string) =>
      env.DB.prepare("INSERT INTO agent_mentions (graph_id, block_uuid, kind, state, created_at) VALUES (?, ?, ?, ?, 1)").bind(WORK_ID, uuid(1), kind, state).run();
    await expect(insert("note", "firing")).rejects.toThrow(/CHECK/);
    await expect(insert("comment", "done")).rejects.toThrow(/CHECK/);
  });
});

describe("routineConfig", () => {
  it("takes the routine's fire URL and token, and names a missing or malformed variable, never its value", () => {
    expect(routineConfig(routineEnv())).toEqual({ url: FIRE_URL, token: FIRE_TOKEN });
    expect(routineConfig(routineEnv({ ROUTINE_FIRE_URL: undefined }))).toEqual({ error: "ROUTINE_FIRE_URL is not set" });
    expect(routineConfig(routineEnv({ ROUTINE_FIRE_TOKEN: undefined }))).toEqual({ error: "ROUTINE_FIRE_TOKEN is not set" });
    for (const url of ["http://api.anthropic.com/v1/claude_code/routines/trig_01/fire", "https://evil.example.com/v1/claude_code/routines/trig_01/fire", "https://api.anthropic.com/v1/claude_code/routines/trig_01/fire?x=1"]) {
      const answer = routineConfig(routineEnv({ ROUTINE_FIRE_URL: url }));
      expect(answer).toEqual({ error: "ROUTINE_FIRE_URL must be https://api.anthropic.com/v1/claude_code/routines/trig_…/fire" });
    }
    const bad = routineConfig(routineEnv({ ROUTINE_FIRE_TOKEN: "sk-ant-api03-wrong kind" }));
    expect(bad).toEqual({ error: "ROUTINE_FIRE_TOKEN must be the routine's token (sk-ant-oat01-…)" });
    expect(JSON.stringify(bad)).not.toContain("wrong kind");
  });
});

describe("deliverMentions refuses before writing or firing", () => {
  it("an unknown graph, a graph with the switch off, and missing secrets, each named", async () => {
    expect(await refused(deliver(comments(1, 1), routineEnv(), OTHER_ID))).toBe(`graph ${OTHER_ID} is not connected`);
    await new GraphStore(env.DB, env.GRAPH_TOKEN_KEY).update("work", { mentions: false });
    expect(await refused(deliver(comments(1, 1)))).toBe("Claude mentions are off for graph 'work'; the owner turns them on in the wizard");
    await new GraphStore(env.DB, env.GRAPH_TOKEN_KEY).update("work", { mentions: true });
    expect(await refused(deliver(comments(1, 1), routineEnv({ ROUTINE_FIRE_TOKEN: undefined })))).toBe("ROUTINE_FIRE_TOKEN is not set");
    expect(await rows()).toEqual([]);
    expect(fired).toEqual([]);
  });

  it("a bad entry refuses the whole call, naming it", async () => {
    const cases: [unknown, string][] = [
      ["not a list", "mentions must be a list"],
      [[], "mentions must hold at least one entry"],
      [comments(1, MAX_PER_CALL + 1), `at most ${MAX_PER_CALL} mentions per call`],
      [[...comments(1, 2), { blockId: "nope", kind: "comment" }], "mentions[2]: blockId must be a UUID"],
      [[{ blockId: uuid(1), kind: "note" }], "mentions[0]: kind must be comment, tagged or task"],
      [[{ blockId: uuid(1), kind: "task" }, { blockId: uuid(1).toUpperCase(), kind: "comment" }], "mentions[1]: the same block as mentions[0]"],
      [[null], "mentions[0]: must be {blockId, kind}"],
    ];
    for (const [mentions, message] of cases) expect(await refused(deliver(mentions)), message).toBe(message);
    expect(await rows()).toEqual([]);
    expect(fired).toEqual([]);
  });
});

describe("deliverMentions fires", () => {
  it("200: one fire per batch with the bearer token and anthropic-version, the text only the alias and kind uuid lines, rows fired with the session", async () => {
    const result = await deliver([{ blockId: uuid(1), kind: "comment" }, { blockId: uuid(2).toUpperCase(), kind: "task" }, { blockId: uuid(3), kind: "tagged" }]);
    expect(result).toEqual({ fired: 3, already: 0, failed: 0, deferred: 0, unknown: 0, sessions: ["https://claude.ai/code/session_1"] });
    expect(fired).toHaveLength(1);
    expect(fired[0].url).toBe(FIRE_URL);
    expect(fired[0].headers).toMatchObject({ authorization: `Bearer ${FIRE_TOKEN}`, "anthropic-version": "2023-06-01", "content-type": "application/json" });
    expect(fired[0].body.text).toBe(
      [
        "Logseq mentions to answer in graph work.",
        "For each line, call get_mention with graph work and that block-id, then answer once as its reply field says and finish as its after field says.",
        `comment ${uuid(1)}`,
        `task ${uuid(2)}`,
        `tagged ${uuid(3)}`,
      ].join("\n"),
    );
    expect(await rows()).toEqual([
      { block_uuid: uuid(1), kind: "comment", state: "fired", fired_at: NOW, session_id: "session_1", session_url: "https://claude.ai/code/session_1", error: null },
      { block_uuid: uuid(2), kind: "task", state: "fired", fired_at: NOW, session_id: "session_1", session_url: "https://claude.ai/code/session_1", error: null },
      { block_uuid: uuid(3), kind: "tagged", state: "fired", fired_at: NOW, session_id: "session_1", session_url: "https://claude.ai/code/session_1", error: null },
    ]);
  });

  it("23 mentions make 3 fires of 10, 10 and 3", async () => {
    const result = await deliver(comments(1, 23));
    expect(result).toMatchObject({ fired: 23, sessions: ["https://claude.ai/code/session_1", "https://claude.ai/code/session_2", "https://claude.ai/code/session_3"] });
    expect(fired.map((f) => f.body.text.split("\n").length - 2)).toEqual([10, 10, 3]);
  });

  it("a block that already fired never fires again: a repeat counts as already, and only the new one fires", async () => {
    await deliver(comments(1, 1));
    const result = await deliver(comments(1, 2));
    expect(result).toMatchObject({ fired: 1, already: 1 });
    expect(fired).toHaveLength(2);
    expect(fired[1].body.text).not.toContain(uuid(1));
    expect(await deliver(comments(1, 2))).toMatchObject({ fired: 0, already: 2, sessions: [] });
    expect(fired).toHaveLength(2);
  });

  it("the same block on another graph is a separate mention", async () => {
    await new GraphStore(env.DB, env.GRAPH_TOKEN_KEY).add({
      alias: "other", graphId: OTHER_ID, graphName: "Other", mode: "read", permission: "read", expiresAt: null, token: "logseq_pat_Other123",
    });
    await new GraphStore(env.DB, env.GRAPH_TOKEN_KEY).update("other", { mentions: true });
    await deliver(comments(1, 1));
    expect(await deliver(comments(1, 1), routineEnv(), OTHER_ID)).toMatchObject({ fired: 1, already: 0 });
  });
});

describe("deliverMentions on a refused or failed fire", () => {
  it("429 with Retry-After: the batch and the rest are deleted, deferred, and the next delivery fires them", async () => {
    answers = [async () => fireOk(1), async () => new Response("slow down", { status: 429, headers: { "Retry-After": "120" } })];
    const result = await deliver(comments(1, 25));
    expect(result).toEqual({ fired: 10, already: 0, failed: 0, deferred: 15, unknown: 0, "retry-after": 120, sessions: ["https://claude.ai/code/session_1"], error: "the routine answered 429" });
    expect(fired).toHaveLength(2);
    expect((await rows()).map((r) => r.state)).toEqual(Array(10).fill("fired"));
    expect(await deliver(comments(1, 25))).toMatchObject({ fired: 15, already: 10 });
  });

  it("503 without Retry-After defers with 60 seconds", async () => {
    answers = [async () => new Response("overloaded", { status: 503 })];
    expect(await deliver(comments(1, 3))).toMatchObject({ fired: 0, deferred: 3, "retry-after": 60, error: "the routine answered 503" });
    expect(await rows()).toEqual([]);
  });

  for (const status of [400, 401, 403, 404]) {
    it(`${status}: the batch is failed with the status, the rest deleted, and nothing more fires`, async () => {
      answers = [async () => new Response("no", { status })];
      const result = await deliver(comments(1, 12));
      expect(result).toEqual({ fired: 0, already: 0, failed: 10, deferred: 2, unknown: 0, sessions: [], error: `the routine answered ${status}` });
      expect(fired).toHaveLength(1);
      const stored = await rows();
      expect(stored).toHaveLength(10);
      expect(new Set(stored.map((r) => `${r.state} ${r.error}`))).toEqual(new Set([`failed ${status}`]));
    });
  }

  it("500: the batch stays firing (a session may have started), the rest deleted, nothing more fires", async () => {
    answers = [async () => new Response("boom", { status: 500 })];
    const result = await deliver(comments(1, 12));
    expect(result).toEqual({ fired: 0, already: 0, failed: 0, deferred: 2, unknown: 10, sessions: [], error: "the routine answered 500" });
    expect(new Set((await rows()).map((r) => `${r.state} ${r.error}`))).toEqual(new Set(["firing 500"]));
    // Left firing, so a later delivery doesn't fire it twice.
    expect(await deliver(comments(1, 1))).toMatchObject({ fired: 0, already: 1 });
  });

  it("a network error and a timeout are unknown too, and the error names neither URL nor token", async () => {
    answers = [async () => { throw new TypeError(`fetch failed for ${FIRE_URL}`); }];
    const network = await deliver(comments(1, 1));
    expect(network).toMatchObject({ unknown: 1, error: "the fire request failed: TypeError" });
    answers = [() => new Promise<Response>(() => {})];
    const slow = await deliver(comments(2, 1), routineEnv(), WORK_ID, { timeoutMs: 20 });
    expect(slow).toMatchObject({ unknown: 1, error: "the fire request timed out" });
    const stored = await rows();
    expect(stored.map((r) => [r.state, r.error])).toEqual([["firing", "network"], ["firing", "timeout"]]);
    expect(JSON.stringify([network, slow, stored])).not.toMatch(/sk-ant|trig_/);
  });

  it("a 200 without a session URL is recorded as fired with what came back", async () => {
    answers = [async () => Response.json({ type: "routine_fire" })];
    expect(await deliver(comments(1, 1))).toMatchObject({ fired: 1, sessions: [] });
    expect((await rows())[0]).toMatchObject({ state: "fired", session_id: null, session_url: null });
  });
});

describe("cost", () => {
  it("pins D1 rows read and written per mention and per batch from D1's meta", async () => {
    const measured: { sql: string; read: number; written: number }[] = [];
    const db = metering(env.DB, measured);
    await deliver(comments(1, 12), routineEnv(), WORK_ID, { db });
    const total = (key: "read" | "written") => measured.reduce((n, m) => n + m[key], 0);
    // The graph row (1 read), 12 inserts (each writes the row and its index entry, reads none), and one
    // update per batch (2 rows read and 1 written per mention): per mention 2 read and 3 written.
    expect(measured.map((m) => m.sql.split(" ").slice(0, 2).join(" "))).toEqual(["SELECT alias,", ...Array(12).fill("INSERT INTO"), "UPDATE agent_mentions", "UPDATE agent_mentions"]);
    expect({ read: total("read"), written: total("written") }).toEqual({ read: 1 + 24, written: 12 * 2 + 12 });
    measured.length = 0;
    await deliver(comments(1, 12), routineEnv(), WORK_ID, { db });
    // A repeat: the graph row; the 12 conflicting inserts read and write nothing, no update, no fetch.
    expect({ read: total("read"), written: total("written") }).toEqual({ read: 1, written: 0 });
    expect(fired).toHaveLength(2);
  });

  it("the wizard's list reads at most the 10 rows it shows, whatever the table holds", async () => {
    await deliver(comments(1, 40));
    const measured: { sql: string; read: number; written: number }[] = [];
    const recent = await recentMentions(metering(env.DB, measured), WORK_ID);
    expect(recent).toHaveLength(10);
    expect(measured.reduce((n, m) => n + m.read, 0)).toBeLessThanOrEqual(10);
  });
});

describe("Mentions entrypoint (stage 4's service binding)", () => {
  it("deliver calls deliverMentions with the Worker's env", async () => {
    const entry = new Mentions(createExecutionContext(), routineEnv({ ROUTINE_FIRE_URL: undefined }));
    await expect(entry.deliver(WORK_ID, comments(1, 1))).rejects.toThrow("ROUTINE_FIRE_URL is not set");
    expect(fired).toEqual([]);
  });
});

function fireOk(n: number): Response {
  return Response.json({ type: "routine_fire", claude_code_session_id: `session_${n}`, claude_code_session_url: `https://claude.ai/code/session_${n}` });
}

/** A D1 database that records each statement's rows read and written from D1's meta (batch included). */
function metering(db: D1Database, measured: { sql: string; read: number; written: number }[]): D1Database {
  const sqlOf = new WeakMap<D1PreparedStatement, string>();
  const wrap = (sql: string, stmt: D1PreparedStatement): D1PreparedStatement => {
    const wrapped = {
      raw: stmt,
      bind: (...v: unknown[]) => wrap(sql, stmt.bind(...v)),
      first: async (column?: string) => {
        const r = await stmt.all<Record<string, unknown>>();
        measured.push({ sql, read: r.meta.rows_read, written: r.meta.rows_written });
        const row = r.results[0] ?? null;
        return column === undefined || row === null ? row : row[column];
      },
      all: async () => {
        const r = await stmt.all();
        measured.push({ sql, read: r.meta.rows_read, written: r.meta.rows_written });
        return r;
      },
      run: async () => {
        const r = await stmt.run();
        measured.push({ sql, read: r.meta.rows_read, written: r.meta.rows_written });
        return r;
      },
    } as unknown as D1PreparedStatement;
    sqlOf.set(wrapped, sql);
    return wrapped;
  };
  return {
    prepare: (sql: string) => wrap(sql, db.prepare(sql)),
    batch: async (statements: D1PreparedStatement[]) => {
      const results = await db.batch(statements.map((s) => (s as unknown as { raw: D1PreparedStatement }).raw));
      results.forEach((r, i) => measured.push({ sql: sqlOf.get(statements[i]) ?? "?", read: r.meta.rows_read, written: r.meta.rows_written }));
      return results;
    },
    exec: (sql: string) => db.exec(sql),
  } as unknown as D1Database;
}
