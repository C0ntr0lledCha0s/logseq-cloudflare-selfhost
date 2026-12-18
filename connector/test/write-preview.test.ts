// LC-42 stage 1: a write preview with Apply / Cancel through MCP elicitation
// (docs/superpowers/specs/2026-12-18-write-preview-elicitation-design.md). Every call here goes
// through mcpHandler, the real tool path, with the sync server stubbed by SYNC.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { GraphStore } from "../src/graphs";
import { mcpHandler } from "../src/mcp";
import { PREVIEW_TOOLS, declaresFormElicitation, writePreviewMode } from "../src/tools/write-preview";
import deletePageDryRun from "./fixtures/readable/delete-page-dry-run.json";
import deletePage from "./fixtures/readable/delete-page.json";
import deleteBlocksDryRun from "./fixtures/readable/delete-blocks-dry-run.json";
import deleteBlocks from "./fixtures/readable/delete-blocks.json";

const ORIGIN = "https://mcp.example.com";
const MODERN = "2026-07-28";
const WORK_ID = "11111111-1111-1111-1111-111111111111";
const PAGE = "6aeee59b-56a8-447b-b682-26dc8b0bf649";
const BLOCK = "8d1c2b6e-4f0a-4c51-9a77-1f0e3b2c4d04";
const FORM = { elicitation: { form: {} } };

type SyncHandler = (request: Request) => Response | Promise<Response>;
let syncHandler: SyncHandler;
let syncRequests: { method: string; url: URL; body: string }[];
let consoleSpies: MockInstance[];

function testEnv(overrides: Record<string, unknown> = {}): Env {
  const sync = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      syncRequests.push({ method: request.method, url: new URL(request.url), body: await request.clone().text() });
      return syncHandler(request);
    },
  } as unknown as Fetcher;
  return { ...env, SYNC: sync, ...overrides } as Env;
}

beforeEach(async () => {
  await env.DB.exec("DELETE FROM graphs");
  await new GraphStore(env.DB, env.GRAPH_TOKEN_KEY).add({
    alias: "work",
    graphId: WORK_ID,
    graphName: "My Work Graph",
    mode: "write",
    permission: "both",
    expiresAt: null,
    token: "logseq_pat_WorkToken123",
  });
  syncRequests = [];
  syncHandler = () => Response.json({ error: "unexpected sync call" }, { status: 500 });
  consoleSpies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
});

afterEach(() => {
  for (const spy of consoleSpies) spy.mockRestore();
});

/** Whether a sync request is a dry run: `dry-run=true` in the query or the body. */
function dryRun(r: { url: URL; body: string }): boolean {
  if (r.url.searchParams.get("dry-run") === "true") return true;
  try {
    return JSON.parse(r.body)?.["dry-run"] === true;
  } catch {
    return false;
  }
}

/** The sync server: snapshot reads answer an empty page or blocks, a dry run `dry`, a delete `applied`. */
function server(dry: () => unknown, applied: unknown): SyncHandler {
  return (request) => {
    const url = new URL(request.url);
    if (request.method === "GET") {
      if (url.pathname.endsWith("/blocks")) {
        const ids = (url.searchParams.get("ids") ?? "").split(",");
        return Response.json({ blocks: ids.map((uuid) => ({ uuid, kind: "block", title: "", markdown: "", "block-count": 0, truncated: false })), missing: [] });
      }
      return Response.json({ uuid: PAGE, kind: "page", title: "Scratch", markdown: "", "block-count": 0, truncated: false });
    }
    return Response.json(dryRun({ url, body: "" }) ? dry() : applied);
  };
}

/** As `server`, reading a body dry run too. */
function bodyServer(dry: () => unknown, applied: unknown): SyncHandler {
  const base = server(dry, applied);
  return async (request) => {
    if (request.method === "GET") return base(request);
    const body = await request.clone().text();
    return Response.json(dryRun({ url: new URL(request.url), body }) ? dry() : applied);
  };
}

/** The writes that reached the sync server, without snapshot reads. */
function writes() {
  return syncRequests.filter((r) => r.method !== "GET").map((r) => (dryRun(r) ? "dry-run" : "apply"));
}

interface Rpc {
  status: number;
  result?: any;
  error?: any;
}

/** One 2026-07-28 tools/call, with the per-request _meta envelope declaring `caps`. */
async function modernCall(
  name: string,
  args: Record<string, unknown>,
  caps: Record<string, unknown>,
  extra: Record<string, unknown> = {},
  e: Env = testEnv(),
): Promise<Rpc> {
  const request = new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": MODERN,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        ...extra,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN,
          "io.modelcontextprotocol/clientInfo": { name: "write-preview-test", version: "0.0.1" },
          "io.modelcontextprotocol/clientCapabilities": caps,
        },
      },
    }),
  });
  return send(request, e);
}

/** One 2025-06-18 tools/call (no envelope, as claude.ai's connections negotiate today). */
async function legacyCall(name: string, args: Record<string, unknown>, e: Env = testEnv()): Promise<Rpc> {
  const request = new Request(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return send(request, e);
}

async function send(request: Request, e: Env): Promise<Rpc> {
  const ctx = createExecutionContext();
  const res = await mcpHandler(e, ctx)(request, e, ctx);
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  const json = res.headers.get("Content-Type")?.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)))
        .find((msg) => msg.id === 1)
    : JSON.parse(text);
  return { status: res.status, result: json.result, error: json.error };
}

function textOf(result: any): string {
  return (result.content as { type: string; text: string }[]).map((c) => c.text).join("\n");
}

interface AuditDbRow {
  id: number;
  tool: string;
  status: string;
  dry_run: number;
  reason: string | null;
  error: string | null;
}

async function lastAuditId(): Promise<number> {
  return (await env.DB.prepare("SELECT id FROM audit_log ORDER BY id DESC LIMIT 1").first<{ id: number }>())?.id ?? 0;
}

async function auditRows(afterId: number): Promise<AuditDbRow[]> {
  return (await env.DB.prepare("SELECT id, tool, status, dry_run, reason, error FROM audit_log WHERE id > ? ORDER BY id").bind(afterId).all<AuditDbRow>())
    .results;
}

const PAGE_ARGS = { graph: "work", "page-id": PAGE, "acknowledge-references": true, reason: "tidy up" };
const PAGE_DRY = { ...deletePageDryRun.response, requires: [] };

/** Round 1 then round 2 of a delete_page preview, answering round 2 with `answer`. */
async function previewThenAnswer(answer: Record<string, unknown> | undefined, args: Record<string, unknown> = PAGE_ARGS) {
  const first = await modernCall("delete_page", PAGE_ARGS, FORM);
  expect(first.status).toBe(200);
  expect(first.result.resultType).toBe("input_required");
  const extra: Record<string, unknown> = { requestState: first.result.requestState };
  if (answer !== undefined) extra.inputResponses = { confirm: answer };
  return { first, second: await modernCall("delete_page", args, FORM, extra) };
}

describe("write preview: the gate", () => {
  it("previews the four deletes that declare a dry run", () => {
    expect(Object.keys(PREVIEW_TOOLS).sort()).toEqual(["delete_blocks", "delete_page", "delete_property", "delete_tag"]);
  });

  it("form elicitation is declared by elicitation.form or a bare elicitation, on a 2026-07-28 envelope only", () => {
    const envelope = (caps: unknown, version = MODERN) => ({
      mcpReq: { envelope: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": caps } },
    });
    expect(declaresFormElicitation(envelope({ elicitation: { form: {} } }))).toBe(true);
    expect(declaresFormElicitation(envelope({ elicitation: {} }))).toBe(true);
    expect(declaresFormElicitation(envelope({ elicitation: { url: {} } }))).toBe(false);
    expect(declaresFormElicitation(envelope({}))).toBe(false);
    expect(declaresFormElicitation(envelope({ elicitation: { form: {} } }, "2025-11-25"))).toBe(false);
    expect(declaresFormElicitation({ mcpReq: {} })).toBe(false);
  });

  it("the setting: deletes by default, off when set, and anything else refused naming the variable", () => {
    expect(writePreviewMode({})).toBe("deletes");
    expect(writePreviewMode({ WRITE_PREVIEW: "off" })).toBe("off");
    expect(writePreviewMode({ WRITE_PREVIEW: "deletes" })).toBe("deletes");
    expect(() => writePreviewMode({ WRITE_PREVIEW: "on" })).toThrow(/WRITE_PREVIEW must be "deletes" or "off"/);
  });

  it.each([
    ["a 2026-07-28 client without elicitation", () => modernCall("delete_page", PAGE_ARGS, {})],
    ["a client declaring only URL elicitation", () => modernCall("delete_page", PAGE_ARGS, { elicitation: { url: {} } })],
    ["a 2025-06-18 client", () => legacyCall("delete_page", PAGE_ARGS)],
    ["the setting off", () => modernCall("delete_page", PAGE_ARGS, FORM, {}, testEnv({ WRITE_PREVIEW: "off" }))],
    ["a call that is itself a dry run", () => modernCall("delete_page", { ...PAGE_ARGS, "dry-run": true }, FORM)],
  ])("%s: no form, the call runs as today", async (_label, call) => {
    syncHandler = server(() => PAGE_DRY, deletePage.response);
    const before = await lastAuditId();
    const res = await call();
    expect(res.status).toBe(200);
    expect(res.error).toBeUndefined();
    expect(res.result.resultType ?? "complete").toBe("complete");
    expect(textOf(res.result)).toMatch(/Logged as audit entry \d+/);
    // One audit row and one write request: the call itself.
    expect(await auditRows(before)).toHaveLength(1);
    expect(writes()).toHaveLength(1);
  });

  it("a tool outside the four (update_block) gets no form even when the client declares it", async () => {
    syncHandler = () => Response.json({ updated: true });
    const res = await modernCall("update_block", { graph: "work", "block-id": BLOCK, body: { title: "x" }, reason: "edit" }, FORM);
    expect(res.result.resultType ?? "complete").toBe("complete");
  });
});
