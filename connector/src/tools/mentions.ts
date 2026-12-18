// get_mention (spec docs/superpowers/specs/2026-12-18-claude-mentions-design.md §2): one read-only
// call that gives a Claude Code routine what it needs to answer a mention, a comment that names the
// agent or a task assigned to it, and says where to post the answer. It reads through getBlocks only
// (2 sync requests for a task or other block, 3 for a comment) and copies named fields, so a hidden
// property or another property's value never reaches Claude.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AuditContext } from "../audit/log";
import { mentionRecord } from "../mentions/fire";
import { ToolError, lookupGraph, resolveGraph, runTool, textResult, withCallGraphs } from "./common";
import type { OnSuccess } from "./readable";
import { type GraphAccess, graphFetch } from "./semantic";
import { ALIAS_PATTERN, GRAPH_PARAM_DESCRIPTION, annotationsFor } from "./spec.mjs";

const TOOL = "get_mention";
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** What every reply from a routine starts with, so the owner (and a later trigger) can tell it apart. */
export const REPLY_MARKER = "🤖 Claude:";

const COMMENT = "logseq.class/Comment";
const COMMENTS = "logseq.class/Comments";
const TASK = "logseq.class/Task";
const STATUS = "logseq.property/status";
const ASSIGNEE = "logseq.property/assignee";

/** connector_help's paragraph on answering a mention. */
export const MENTION_HELP =
  `To answer a mention (a comment that names the agent page, or a task assigned to it), call get_mention with the block's UUID first. It returns kind (comment, task or other), the block, its page, and for a comment the thread (the Comments block and its comments as an outline) and the commented block. Answer with the tool and target its reply field names: for a comment, insert_block_children under the thread's Comments block with properties {"Tags": ["${COMMENT}"]}, so the answer joins the thread as a comment; for a task, insert_block_children under the task, then set its Status (Doing while you work, Done when finished) with set_block_property. Start every answer's first line with "${REPLY_MARKER}" and answer once. A range thread (one thread over several blocks) has range-thread true and commented null: its blocks aren't readable yet, so read the page outline around the thread instead.`;

export const MENTION_DESCRIPTION =
  `Read-only; changes nothing. For one block (block-id, a UUID), returns graph; kind: comment (tagged Comment), task (tagged Task) or other; block (uuid, title, tags as titles, its outline with any children and truncated, and for a task status and assignee as titles); page (uuid and title, or null when the server doesn't return it); and reply: {tool, target-id, properties, marker}, where to post the answer, or null when there is nowhere to post one. For a comment it also returns thread (the Comments block's uuid, its comments as an outline, and truncated), commented (the block the thread is on: uuid and title) and range-thread: true when the thread sits at the top of the page, so it covers several blocks and commented is null; null when it sits under a block, which is then the commented block (a range thread over that block's children can't be told apart until its blocks can be read). A comment whose parent isn't a Comments block gets thread, commented and reply null and a note. state is the connector's record of this mention: firing, fired or failed, or null when it never fired; fired-at (ISO) and session-url say when and which session answered it. Content tagged Private is not returned: a block the server doesn't return is refused as not found. Makes 2 sync requests (3 for a comment) and reads 1 D1 row.`;

interface Block {
  uuid: string;
  title: string;
  "page-id"?: string;
  "parent-id"?: string;
  tags: { ident?: string; title: string }[];
  properties: { ident: string; value: unknown }[];
  markdown?: string;
  truncated?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One getBlocks entry, checked for the fields this tool reads. */
function toBlock(raw: unknown): Block {
  if (!isRecord(raw) || typeof raw.uuid !== "string" || typeof raw.title !== "string") {
    throw new ToolError("getBlocks returned a block without uuid or title", "bad-response");
  }
  const tags = Array.isArray(raw.tags) ? raw.tags.filter(isRecord).map((t) => ({ ident: typeof t.ident === "string" ? t.ident : undefined, title: String(t.title ?? "") })) : [];
  const properties = Array.isArray(raw.properties)
    ? raw.properties.filter(isRecord).filter((p) => typeof p.ident === "string").map((p) => ({ ident: p.ident as string, value: p.value }))
    : [];
  return {
    uuid: raw.uuid,
    title: raw.title,
    "page-id": typeof raw["page-id"] === "string" ? raw["page-id"] : undefined,
    "parent-id": typeof raw["parent-id"] === "string" ? raw["parent-id"] : undefined,
    tags,
    properties,
    markdown: typeof raw.markdown === "string" ? raw.markdown : undefined,
    truncated: typeof raw.truncated === "boolean" ? raw.truncated : undefined,
  };
}

const tagged = (block: Block, ident: string) => block.tags.some((t) => t.ident === ident);

/** A property's value as titles: a reference's title, or each reference's in a many-valued one. */
function titles(block: Block, ident: string): string[] {
  const value = block.properties.find((p) => p.ident === ident)?.value;
  const one = (v: unknown) => (isRecord(v) && typeof v.title === "string" ? [v.title] : typeof v === "string" ? [v] : []);
  return Array.isArray(value) ? value.flatMap(one) : one(value);
}

/** getBlocks for `ids` (deduplicated, in order), as a map by lower-case UUID. */
async function getBlocks(access: GraphAccess, alias: string, pat: string, graphId: string, ids: string[], view: "summary" | "outline"): Promise<Map<string, Block>> {
  const unique = [...new Set(ids.map((i) => i.toLowerCase()))];
  const response = await graphFetch(access, alias, pat, {
    method: "GET",
    path: `/api/v1/graphs/${encodeURIComponent(graphId)}/blocks`,
    query: { ids: unique.join(","), view },
  });
  const body = await response.json();
  if (!isRecord(body) || !Array.isArray(body.blocks)) throw new ToolError("getBlocks returned no blocks list", "bad-response");
  return new Map(body.blocks.map(toBlock).map((b) => [b.uuid.toLowerCase(), b]));
}

/** The answer for one block; every read goes through getBlocks. */
export async function readMention(access: GraphAccess, alias: string, pat: string, graphId: string, blockId: string): Promise<Record<string, unknown>> {
  const first = await getBlocks(access, alias, pat, graphId, [blockId], "outline");
  const block = first.get(blockId.toLowerCase());
  if (!block) throw new ToolError(`block not found: ${blockId} (it may not exist, or be Private)`, "not-found");
  const kind = tagged(block, TASK) ? "task" : tagged(block, COMMENT) ? "comment" : "other";
  const blockPart: Record<string, unknown> = {
    uuid: block.uuid,
    title: block.title,
    tags: block.tags.map((t) => t.title),
    ...(kind === "task" ? { status: titles(block, STATUS)[0] ?? null, assignee: titles(block, ASSIGNEE) } : {}),
    outline: block.markdown ?? null,
    truncated: block.truncated ?? false,
  };
  const pageId = block["page-id"];
  const pageOf = (blocks: Map<string, Block>) => {
    const page = pageId ? blocks.get(pageId.toLowerCase()) : undefined;
    return page ? { uuid: page.uuid, title: page.title } : null;
  };

  if (kind !== "comment") {
    const page = pageId ? pageOf(await getBlocks(access, alias, pat, graphId, [pageId], "summary")) : null;
    const reply = kind === "task" ? { tool: "insert_block_children", "target-id": block.uuid, properties: null, marker: REPLY_MARKER } : null;
    return { kind, block: blockPart, page, reply };
  }

  const parentId = block["parent-id"];
  const thread = parentId ? (await getBlocks(access, alias, pat, graphId, [parentId], "outline")).get(parentId.toLowerCase()) : undefined;
  if (!thread || !tagged(thread, COMMENTS)) {
    const page = pageId ? pageOf(await getBlocks(access, alias, pat, graphId, [pageId], "summary")) : null;
    return {
      kind, block: blockPart, page, thread: null, commented: null, "range-thread": null, reply: null,
      note: "this comment is not in a comment thread (its parent isn't a Comments block), so there is nowhere to reply",
    };
  }
  const onId = thread["parent-id"];
  const onPage = onId !== undefined && pageId !== undefined && onId.toLowerCase() === pageId.toLowerCase();
  const last = await getBlocks(access, alias, pat, graphId, [onId, pageId].filter((i): i is string => i !== undefined), "summary");
  const on = onId && !onPage ? last.get(onId.toLowerCase()) : undefined;
  return {
    kind,
    block: blockPart,
    page: pageOf(last),
    thread: { uuid: thread.uuid, outline: thread.markdown ?? null, truncated: thread.truncated ?? false },
    commented: on ? { uuid: on.uuid, title: on.title } : null,
    "range-thread": onPage ? true : null,
    reply: { tool: "insert_block_children", "target-id": thread.uuid, properties: { Tags: [COMMENT] }, marker: REPLY_MARKER },
  };
}

/** Registers get_mention. Each call leaves one `kind = 'read'` audit row, `ok` or `error`. */
export function registerMentionTool(server: McpServer, access: GraphAccess, onSuccess: OnSuccess, audit: AuditContext): void {
  server.registerTool(
    TOOL,
    {
      description: MENTION_DESCRIPTION,
      inputSchema: z.object({
        graph: z.string().regex(new RegExp(ALIAS_PATTERN)).describe(GRAPH_PARAM_DESCRIPTION),
        "block-id": z.string().regex(UUID).describe("The mention's block UUID: the comment, or the task"),
      }),
      annotations: annotationsFor(TOOL),
    },
    ({ graph: alias, "block-id": blockId }) =>
      runTool(TOOL, alias, () =>
        withCallGraphs(async () => {
          let status: "ok" | "error" = "error";
          try {
            const graph = await resolveGraph(access, alias, false);
            const mention = await readMention(access, alias, graph.pat, graph.graphId, blockId);
            // One D1 row read by primary key (none on a miss).
            const record = await mentionRecord(access.env.DB, graph.graphId, blockId);
            const answer = {
              graph: alias,
              ...mention,
              state: record?.state ?? null,
              "fired-at": record?.firedAt != null ? new Date(record.firedAt).toISOString() : null,
              "session-url": record?.sessionUrl ?? null,
            };
            status = "ok";
            onSuccess(TOOL, alias);
            return textResult(JSON.stringify(answer, null, 2));
          } finally {
            try {
              const graphId = (await lookupGraph(access, alias))?.graphId ?? null;
              await audit.log.recordRead(TOOL, status, graphId, alias, [], 0);
            } catch (error) {
              console.error(`audit-read-failed tool=${TOOL} graph=${alias} ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }),
      ),
  );
}
