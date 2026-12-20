// get_mention (spec docs/superpowers/specs/2026-12-18-claude-mentions-design.md §2, plan stage 2).
// The real tool runs through mcpHandler on real D1; only SYNC is stubbed, serving getBlocks from a
// small fixture graph the way patch 0002's handler answers it (blocks in request order, the rest in
// `missing`, `view=outline` adding markdown, block-count and truncated), and recording each request.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import committedManifest from "../tools-manifest.json";
import { GraphStore } from "../src/graphs";
import { mcpHandler } from "../src/mcp";
import { CONNECTOR_HELP } from "../src/tools/handwritten";
import { MENTION_DESCRIPTION, MENTION_HELP, REPLY_MARKER } from "../src/tools/mentions";
import { FIRST_LINES, HANDWRITTEN_TOOLS, SEMANTIC_TOOLS, annotationsFor } from "../src/tools/spec.mjs";

const ORIGIN = "https://mcp.example.com";
const WORK_ID = "11111111-1111-1111-1111-111111111111";
const WORK_TOKEN = "logseq_pat_WorkToken123";

const id = (n: number) => `aaaaaaaa-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const PAGE = id(1);
const COMMENTED = id(2);
const THREAD = id(3);
const COMMENT = id(4);
const RANGE_THREAD = id(6);
const RANGE_COMMENT = id(7);
const TASK = id(8);
const PLAIN = id(9);
const STRAY = id(10);
const AGENT_PAGE = id(11);
const MISSING = id(12);
const TAGGED = id(13);
const PLAIN_COMMENT = id(14);
const ASK_COMMENT = id(15);
const OTHER_TASK = id(16);
const ANSWERED = id(17);

const COMMENT_TAG = { uuid: id(100), ident: "logseq.class/Comment", title: "Comment" };
const COMMENTS_TAG = { uuid: id(101), ident: "logseq.class/Comments", title: "Comments" };
const TASK_TAG = { uuid: id(102), ident: "logseq.class/Task", title: "Task" };
// User tags carry a generated ident, so the agent tag is matched by its title.
const CLAUDE_TAG = { uuid: id(103), ident: "user.class/Claude-x1Yz", title: "Claude" };
const ASK_TAG = { uuid: id(104), ident: "user.class/ask-Ab3d", title: "ask" };
const CLAUDE_STATUS = (title: string) => ({ ident: "user.property/claude-status-Q9w", title: "claude-status", type: "default", value: { uuid: id(201), title } });

type Fixture = { uuid: string; kind: string; title: string; "page-id"?: string; "parent-id"?: string; tags?: unknown[]; properties: unknown[]; markdown: string };

/** The graph as getBlocks sees it; `markdown` is what view=outline adds. */
const GRAPH: Record<string, Fixture> = {
  [PAGE]: { uuid: PAGE, kind: "page", title: "Weekly plan", properties: [], markdown: "- whole page outline" },
  [COMMENTED]: { uuid: COMMENTED, kind: "block", title: "Ship the release", "page-id": PAGE, "parent-id": PAGE, properties: [], markdown: "- Ship the release" },
  [THREAD]: {
    uuid: THREAD, kind: "block", title: "", "page-id": PAGE, "parent-id": COMMENTED, tags: [COMMENTS_TAG], properties: [],
    markdown: "- \n  - can you check the date? #Claude\n  - I think it's Friday",
  },
  [COMMENT]: {
    uuid: COMMENT, kind: "block", title: "can you check the date? #Claude", "page-id": PAGE, "parent-id": THREAD, tags: [COMMENT_TAG, CLAUDE_TAG], properties: [],
    markdown: "- can you check the date? #Claude",
  },
  [RANGE_THREAD]: { uuid: RANGE_THREAD, kind: "block", title: "", "page-id": PAGE, "parent-id": PAGE, tags: [COMMENTS_TAG], properties: [], markdown: "- \n  - summarise these #Claude" },
  [RANGE_COMMENT]: {
    uuid: RANGE_COMMENT, kind: "block", title: "summarise these #Claude", "page-id": PAGE, "parent-id": RANGE_THREAD, tags: [COMMENT_TAG, CLAUDE_TAG], properties: [],
    markdown: "- summarise these #Claude",
  },
  [TASK]: {
    uuid: TASK, kind: "block", title: "Draft the board paper", "page-id": PAGE, "parent-id": PAGE, tags: [TASK_TAG],
    properties: [
      { ident: "logseq.property/status", title: "Status", type: "default", value: { uuid: id(200), ident: "logseq.property/status.todo", title: "Todo" } },
      { ident: "logseq.property/assignee", title: "Assignee", type: "node", value: [{ uuid: AGENT_PAGE, title: "Claude" }] },
      { ident: "user.property/secret-ish", title: "Other", type: "default", value: "not copied" },
    ],
    markdown: "- TODO Draft the board paper\n  - 🤖 Claude: an earlier reply",
  },
  [PLAIN]: { uuid: PLAIN, kind: "block", title: "Just a note", "page-id": PAGE, "parent-id": PAGE, properties: [], markdown: "- Just a note" },
  [STRAY]: { uuid: STRAY, kind: "block", title: "stray comment #Claude", "page-id": PAGE, "parent-id": PLAIN, tags: [COMMENT_TAG, CLAUDE_TAG], properties: [], markdown: "- stray comment #Claude" },
  [TAGGED]: { uuid: TAGGED, kind: "block", title: "Summarise this page #claude", "page-id": PAGE, "parent-id": PAGE, tags: [CLAUDE_TAG], properties: [], markdown: "- Summarise this page #claude" },
  [PLAIN_COMMENT]: { uuid: PLAIN_COMMENT, kind: "block", title: "I think it's Friday", "page-id": PAGE, "parent-id": THREAD, tags: [COMMENT_TAG], properties: [], markdown: "- I think it's Friday" },
  [ASK_COMMENT]: { uuid: ASK_COMMENT, kind: "block", title: "what's left? #ask", "page-id": PAGE, "parent-id": THREAD, tags: [COMMENT_TAG, ASK_TAG], properties: [], markdown: "- what's left? #ask" },
  [OTHER_TASK]: {
    uuid: OTHER_TASK, kind: "block", title: "Book the venue", "page-id": PAGE, "parent-id": PAGE, tags: [TASK_TAG],
    properties: [{ ident: "logseq.property/assignee", title: "Assignee", type: "node", value: [{ uuid: id(300), title: "Sam" }] }],
    markdown: "- TODO Book the venue",
  },
  [ANSWERED]: {
    uuid: ANSWERED, kind: "block", title: "is this right? #Claude", "page-id": PAGE, "parent-id": THREAD, tags: [COMMENT_TAG, CLAUDE_TAG], properties: [CLAUDE_STATUS("answered")],
    markdown: "- is this right? #Claude",
  },
};

let syncRequests: { method: string; path: string; ids: string[]; view: string | null }[];
let consoleSpies: MockInstance[];

function sync(): Fetcher {
  return {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const ids = (url.searchParams.get("ids") ?? "").split(",").filter(Boolean);
      const view = url.searchParams.get("view");
      syncRequests.push({ method: request.method, path: url.pathname, ids, view });
      if (request.headers.get("Authorization") !== `Bearer ${WORK_TOKEN}`) return Response.json({ error: "unauthorised" }, { status: 401 });
      if (request.method !== "GET" || url.pathname !== `/api/v1/graphs/${WORK_ID}/blocks`) {
        return Response.json({ error: `unexpected sync call ${request.method} ${url.pathname}` }, { status: 599 });
      }
      const blocks = ids.flatMap((i) => {
        const found = GRAPH[i];
        if (!found) return [];
        const { markdown, ...rest } = found;
        return [view === "outline" ? { ...rest, markdown, "block-count": markdown.split("\n").length, truncated: false } : rest];
      });
      return Response.json({ blocks, missing: ids.filter((i) => !GRAPH[i]) });
    },
  } as unknown as Fetcher;
}

function testEnv(): Env {
  return { ...env, SYNC: sync(), AI: undefined, VECTORIZE: undefined, SEMANTIC_MAX_VECTORS: undefined } as unknown as Env;
}

async function rpc(e: Env, method: string, params: unknown): Promise<any> {
  const request = new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const ctx = createExecutionContext();
  const res = await mcpHandler(e, ctx)(request, e, ctx);
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  const json = res.headers.get("Content-Type")?.includes("text/event-stream")
    ? text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6))).find((m) => m.id === 1)
    : JSON.parse(text);
  expect(json.error).toBeUndefined();
  return json.result;
}

async function call(args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
  const result = await rpc(testEnv(), "tools/call", { name: "get_mention", arguments: { graph: "work", ...args } });
  return { isError: result.isError === true, text: result.content.map((c: { text: string }) => c.text).join("\n") };
}

async function mention(blockId: string): Promise<any> {
  const result = await call({ "block-id": blockId });
  expect(result.isError, result.text).toBe(false);
  return JSON.parse(result.text);
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM graphs; DELETE FROM audit_log; DELETE FROM agent_mentions;");
  await new GraphStore(env.DB, env.GRAPH_TOKEN_KEY).add({
    alias: "work", graphId: WORK_ID, graphName: "Work", mode: "write", permission: "both", expiresAt: null, token: WORK_TOKEN,
  });
  syncRequests = [];
  consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
});

afterEach(() => {
  for (const spy of consoleSpies) spy.mockRestore();
});

describe("get_mention", () => {
  it("a comment tagged #Claude: the thread, the commented block, the page, where to reply and to set claude-status after, in 3 sync requests", async () => {
    const body = await mention(COMMENT);
    expect(body).toMatchObject({
      graph: "work",
      "agent-tag": "Claude",
      kind: "comment",
      block: { uuid: COMMENT, title: "can you check the date? #Claude", tags: ["Comment", "Claude"], "claude-status": null, outline: "- can you check the date? #Claude" },
      page: { uuid: PAGE, title: "Weekly plan" },
      thread: { uuid: THREAD, outline: "- \n  - can you check the date? #Claude\n  - I think it's Friday", truncated: false },
      commented: { uuid: COMMENTED, title: "Ship the release" },
      "range-thread": null,
      reply: { tool: "insert_block_children", "target-id": THREAD, properties: { Tags: ["logseq.class/Comment"] }, marker: REPLY_MARKER },
      after: { tool: "set_block_property", "block-id": COMMENT, property: "claude-status", value: "answered" },
    });
    expect(syncRequests.map((r) => [r.ids, r.view])).toEqual([
      [[COMMENT], "outline"],
      [[THREAD], "outline"],
      [[COMMENTED, PAGE], "summary"],
    ]);
  });

  it("a thread at the top of a page is a range thread: range-thread true, commented null (stage 4 reads its blocks)", async () => {
    const body = await mention(RANGE_COMMENT);
    expect(body).toMatchObject({ kind: "comment", thread: { uuid: RANGE_THREAD }, commented: null, "range-thread": true, reply: { "target-id": RANGE_THREAD } });
    // The thread's parent is the page, so the last read asks for the page once.
    expect(syncRequests.at(-1)).toMatchObject({ ids: [PAGE], view: "summary" });
    expect(syncRequests).toHaveLength(3);
  });

  it("a block tagged #Claude outside a comment thread: kind tagged, reply as a child of the block, then set its claude-status", async () => {
    const body = await mention(TAGGED);
    expect(body).toEqual({
      graph: "work",
      "agent-tag": "Claude",
      kind: "tagged",
      block: { uuid: TAGGED, title: "Summarise this page #claude", tags: ["Claude"], "claude-status": null, outline: "- Summarise this page #claude", truncated: false },
      page: { uuid: PAGE, title: "Weekly plan" },
      reply: { tool: "insert_block_children", "target-id": TAGGED, properties: null, marker: REPLY_MARKER },
      after: { tool: "set_block_property", "block-id": TAGGED, property: "claude-status", value: "answered" },
      state: null,
      "fired-at": null,
      "session-url": null,
    });
    expect(syncRequests.map((r) => [r.ids, r.view])).toEqual([[[TAGGED], "outline"], [[PAGE], "summary"]]);
  });

  it("a block tagged Comment and #Claude whose parent isn't a Comments block is answered as a tagged block, with a note saying why", async () => {
    const body = await mention(STRAY);
    expect(body).toMatchObject({
      kind: "tagged",
      page: { uuid: PAGE, title: "Weekly plan" },
      reply: { tool: "insert_block_children", "target-id": STRAY, properties: null },
      after: { "block-id": STRAY, property: "claude-status", value: "answered" },
    });
    expect(body.thread).toBeUndefined();
    expect(body.note).toMatch(/not in a comment thread/);
  });

  it("an answered comment says so: claude-status answered and a note that it needs no reply", async () => {
    const body = await mention(ANSWERED);
    expect(body).toMatchObject({ kind: "comment", block: { "claude-status": "answered" } });
    expect(body.note).toMatch(/already answered/);
  });

  it("the agent tag is the graph's setting: with 'ask', a #ask comment is a mention and a #Claude one is refused", async () => {
    await new GraphStore(env.DB, env.GRAPH_TOKEN_KEY).update("work", { mentionTag: "ask" });
    expect(await mention(ASK_COMMENT)).toMatchObject({ "agent-tag": "ask", kind: "comment", reply: { "target-id": THREAD } });
    const refused = await call({ "block-id": COMMENT });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(`not a mention: ${COMMENT} is not tagged #ask`);
  });

  it("a task: status, assignee, its outline with earlier replies, and the task as the reply target, in 2 sync requests", async () => {
    const body = await mention(TASK);
    expect(body).toEqual({
      graph: "work",
      "agent-tag": "Claude",
      kind: "task",
      block: {
        uuid: TASK, title: "Draft the board paper", tags: ["Task"], status: "Todo", assignee: ["Claude"],
        outline: "- TODO Draft the board paper\n  - 🤖 Claude: an earlier reply", truncated: false,
      },
      page: { uuid: PAGE, title: "Weekly plan" },
      reply: { tool: "insert_block_children", "target-id": TASK, properties: null, marker: REPLY_MARKER },
      after: { tool: "set_block_property", "block-id": TASK, property: "Status", value: "Done" },
      state: null,
      "fired-at": null,
      "session-url": null,
    });
    expect(syncRequests.map((r) => [r.ids, r.view])).toEqual([[[TASK], "outline"], [[PAGE], "summary"]]);
  });

  it("state, fired-at and session-url come from the connector's record of the mention (stage 3)", async () => {
    await env.DB.prepare(
      "INSERT INTO agent_mentions (graph_id, block_uuid, kind, state, created_at, fired_at, session_id, session_url) VALUES (?, ?, 'comment', 'fired', 1, ?, 's1', ?)",
    )
      .bind(WORK_ID, COMMENT, Date.parse("2026-12-18T09:00:00.000Z"), "https://claude.ai/code/session_1")
      .run();
    expect(await mention(COMMENT.toUpperCase())).toMatchObject({ state: "fired", "fired-at": "2026-12-18T09:00:00.000Z", "session-url": "https://claude.ai/code/session_1" });
    expect(await mention(TASK)).toMatchObject({ state: null, "fired-at": null, "session-url": null });
  });

  it("refuses a block that isn't a mention, naming the block and the reason: untagged, an untagged comment, a task assigned to someone else", async () => {
    for (const [blockId, reason] of [
      [PLAIN, "is not tagged #Claude and is not a task assigned to Claude"],
      [PLAIN_COMMENT, "is not tagged #Claude and is not a task assigned to Claude"],
      [OTHER_TASK, "is not tagged #Claude and is not a task assigned to Claude"],
    ]) {
      const result = await call({ "block-id": blockId });
      expect(result.isError, blockId).toBe(true);
      expect(result.text, blockId).toContain(`not a mention: ${blockId} ${reason}`);
    }
    // Refused after the first read: nothing more is fetched.
    expect(syncRequests.map((r) => r.ids)).toEqual([[PLAIN], [PLAIN_COMMENT], [OTHER_TASK]]);
  });

  it("refuses a block the server doesn't return, naming it, and still records the read as error", async () => {
    const result = await call({ "block-id": MISSING });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(`block not found: ${MISSING}`);
    const rows = (await env.DB.prepare("SELECT tool, kind, status, alias FROM audit_log").all()).results;
    expect(rows).toEqual([{ tool: "get_mention", kind: "read", status: "error", alias: "work" }]);
  });

  it("refuses a block-id that isn't a UUID before any sync request", async () => {
    const result = await call({ "block-id": "not-a-uuid" });
    expect(result.isError).toBe(true);
    expect(syncRequests).toEqual([]);
  });

  it("refuses an unknown graph before any sync request", async () => {
    const result = await call({ graph: "nope", "block-id": COMMENT });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/unknown graph 'nope'/);
    expect(syncRequests).toEqual([]);
  });

  it("records one ok read row per call", async () => {
    await mention(TASK);
    const rows = (await env.DB.prepare("SELECT tool, kind, status, graph_id FROM audit_log").all()).results;
    expect(rows).toEqual([{ tool: "get_mention", kind: "read", status: "ok", graph_id: WORK_ID }]);
  });
});

describe("get_mention in the contract", () => {
  it("is hand-written, not semantic, READ, with a first line of at most 100 characters, and in the manifest once", () => {
    expect(HANDWRITTEN_TOOLS).toContain("get_mention");
    expect(SEMANTIC_TOOLS).not.toContain("get_mention");
    expect(annotationsFor("get_mention")).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    const line = (FIRST_LINES as Record<string, string>).get_mention;
    expect(line.length).toBeLessThanOrEqual(100);
    expect(committedManifest.filter((e) => e.name === "get_mention")).toEqual([
      { name: "get_mention", method: null, path: null, annotations: annotationsFor("get_mention"), firstLine: line },
    ]);
  });

  it("connector_help says how to answer a mention: the agent tag, the marker, the Comment tag and claude-status", () => {
    expect(CONNECTOR_HELP).toContain(MENTION_HELP);
    expect(MENTION_HELP).toContain("get_mention");
    expect(MENTION_HELP).toContain("#Claude");
    expect(MENTION_HELP).toContain("claude-status");
    expect(MENTION_HELP).toContain(REPLY_MARKER);
    expect(MENTION_HELP).toContain("logseq.class/Comment");
  });

  it("says a Private mention is refused as not found (LC-145), in the description and connector_help", async () => {
    // getBlocks lists Private ids under missing (patch 0067), so get_mention refuses them as not found.
    const tool = (await rpc(testEnv(), "tools/list", {})).tools.find((t: { name: string }) => t.name === "get_mention");
    for (const [where, text] of [["description", tool.description as string], ["connector_help", MENTION_HELP]]) {
      expect(text, where).toMatch(/a mention on a Private page,? or under a Private block,? is refused as not found/i);
      expect(text, where).not.toContain("does not filter Private content yet");
      expect(text, where).not.toMatch(/Private is not returned|Private never comes back/);
    }
    expect(tool.description).toContain(MENTION_DESCRIPTION);
  });

  it("its description starts with the first line and asks for a UUID block-id", async () => {
    const tool = (await rpc(testEnv(), "tools/list", {})).tools.find((t: { name: string }) => t.name === "get_mention");
    expect(tool.description.split("\n")[0]).toBe((FIRST_LINES as Record<string, string>).get_mention);
    expect(tool.inputSchema.required).toEqual(["graph", "block-id"]);
  });
});
