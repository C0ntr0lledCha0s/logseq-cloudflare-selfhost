// get_mention (spec docs/superpowers/specs/2026-12-18-claude-mentions-design.md §2): one read-only
// call that gives a Claude Code routine what it needs to answer a mention, a block given the agent
// tag (#Claude by default, most often a comment) or a task assigned to the agent, and says where to
// post the answer and what to set after it. It reads through getBlocks only (2 sync requests for a
// tagged block or task, 3 for a comment) and copies named fields, so a hidden property or another
// property's value never reaches Claude.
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
/** The agent tag's property: open while an ask waits, answered once the routine has replied. */
export const STATUS_PROPERTY = "claude-status";
const ANSWERED = "answered";

/** connector_help's paragraph on answering a mention. */
export const MENTION_HELP =
  `To answer a mention, call get_mention with the block's UUID first. A mention is a block the owner gave the agent tag (#Claude unless the owner renamed it; get_mention returns it as agent-tag), most often a comment, or a task assigned to the agent; anything else is refused. It returns kind (comment, tagged or task), the block, its page, reply (where to post the answer) and after (what to set once it's posted), and for a comment the thread (the Comments block and its comments as an outline) and the commented block. Answer with the tool and target its reply field names: for a comment, insert_block_children under the thread's Comments block with properties {"Tags": ["${COMMENT}"]}, so the answer joins the thread as a comment; for a tagged block or a task, insert_block_children under the block. Start every answer's first line with "${REPLY_MARKER}" and answer once. Then call set_block_property as after says: ${STATUS_PROPERTY} answered for a comment or tagged block, Status Done for a task (Doing while you work). A block whose ${STATUS_PROPERTY} is already answered needs no reply: editing it doesn't ask again, and a follow-up is a new comment with the tag. A range thread (one thread over several blocks) has range-thread true and commented null: its blocks aren't readable yet, so read the page outline around the thread instead. get_mention does not filter Private content yet (LC-145): a mention on a Private page comes back with its thread and page.`;

export const MENTION_DESCRIPTION =
  `Read-only; changes nothing. For one block (block-id, a UUID), returns graph; agent-tag, the graph's agent tag (Claude unless the owner renamed it in the wizard); kind: comment (tagged Comment and the agent tag, in a comment thread), tagged (given the agent tag outside a comment thread) or task (tagged Task, assigned to the agent); block (uuid, title, tags as titles, its outline with any children and truncated, ${STATUS_PROPERTY} (open, answered or null) for a block with the agent tag, and for a task status and assignee as titles); page (uuid and title, or null when the server doesn't return it); reply: {tool, target-id, properties, marker}, where to post the answer; and after: {tool, block-id, property, value}, what to set once the answer is posted (${STATUS_PROPERTY} answered, or a task's Status Done). For a comment it also returns thread (the Comments block's uuid, its comments as an outline, and truncated), commented (the block the thread is on: uuid and title) and range-thread: true when the thread sits at the top of the page, so it covers several blocks and commented is null; null when it sits under a block, which is then the commented block (a range thread over that block's children can't be told apart until its blocks can be read). A note says why when a tagged comment isn't in a comment thread (it is answered as a tagged block) or the block is already answered. state is the connector's record of this mention: firing, fired or failed, or null when it never fired; fired-at (ISO) and session-url say when and which session answered it. A block without the agent tag that isn't a task assigned to the agent is refused as not a mention. get_mention does not filter Private content yet (LC-145): a mention on a Private page, or under a Private block, is returned with its thread and page like any other. A block the server doesn't return is refused as not found. Makes 2 sync requests (3 for a block tagged Comment) and reads 1 D1 row.`;

interface Block {
  uuid: string;
  title: string;
  "page-id"?: string;
  "parent-id"?: string;
  tags: { ident?: string; title: string }[];
  properties: { ident: string; title?: string; value: unknown }[];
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
    ? raw.properties.filter(isRecord).filter((p) => typeof p.ident === "string").map((p) => ({ ident: p.ident as string, title: typeof p.title === "string" ? p.title : undefined, value: p.value }))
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

/** Whether `block` carries the agent tag. User tags have generated idents, so the tag is matched by title. */
const hasAgentTag = (block: Block, tag: string) => block.tags.some((t) => t.title.toLowerCase() === tag.toLowerCase());

/** A property's value by its title (case ignored): claude-status is a user property, so its ident is generated. */
function titledValue(block: Block, title: string): string | null {
  const value = block.properties.find((p) => p.title?.toLowerCase() === title.toLowerCase())?.value;
  return isRecord(value) && typeof value.title === "string" ? value.title : typeof value === "string" ? value : null;
}

/** What the routine does once its reply is posted: mark the ask answered, or a task Done. */
const after = (blockId: string, property: string, value: string) => ({ tool: "set_block_property", "block-id": blockId, property, value });

/**
 * The answer for one block; every read goes through getBlocks. `tag` is the graph's agent tag
 * (mentionTag, default Claude). A comment given the tag is kind comment, another block given it is
 * kind tagged, and a task assigned to the agent is kind task; any other block is refused as not a
 * mention after the first read.
 */
export async function readMention(access: GraphAccess, alias: string, pat: string, graphId: string, blockId: string, tag: string): Promise<Record<string, unknown>> {
  const first = await getBlocks(access, alias, pat, graphId, [blockId], "outline");
  const block = first.get(blockId.toLowerCase());
  if (!block) throw new ToolError(`block not found: ${blockId} (it may not exist, or be Private)`, "not-found");
  const asked = hasAgentTag(block, tag);
  const isTask = tagged(block, TASK);
  const assignee = isTask ? titles(block, ASSIGNEE) : [];
  if (!asked && !assignee.some((a) => a.toLowerCase() === tag.toLowerCase())) {
    throw new ToolError(`not a mention: ${blockId} is not tagged #${tag} and is not a task assigned to ${tag}`, "not-a-mention");
  }
  const claudeStatus = asked ? titledValue(block, STATUS_PROPERTY) : null;
  const blockPart: Record<string, unknown> = {
    uuid: block.uuid,
    title: block.title,
    tags: block.tags.map((t) => t.title),
    ...(isTask ? { status: titles(block, STATUS)[0] ?? null, assignee } : {}),
    ...(asked ? { [STATUS_PROPERTY]: claudeStatus } : {}),
    outline: block.markdown ?? null,
    truncated: block.truncated ?? false,
  };
  const notes: string[] = [];
  if (claudeStatus?.toLowerCase() === ANSWERED) {
    notes.push(`already answered (${STATUS_PROPERTY} is ${ANSWERED}): editing it doesn't ask again, and a follow-up is a new comment tagged #${tag}`);
  }
  const pageId = block["page-id"];
  const pageOf = (blocks: Map<string, Block>) => {
    const page = pageId ? blocks.get(pageId.toLowerCase()) : undefined;
    return page ? { uuid: page.uuid, title: page.title } : null;
  };
  const withNote = (answer: Record<string, unknown>) => (notes.length > 0 ? { ...answer, note: notes.join("; ") } : answer);
  const asChild = async (kind: "tagged" | "task") => {
    const page = pageId ? pageOf(await getBlocks(access, alias, pat, graphId, [pageId], "summary")) : null;
    return withNote({
      kind,
      block: blockPart,
      page,
      reply: { tool: "insert_block_children", "target-id": block.uuid, properties: null, marker: REPLY_MARKER },
      after: kind === "task" ? after(block.uuid, "Status", "Done") : after(block.uuid, STATUS_PROPERTY, ANSWERED),
    });
  };

  if (!asked) return asChild("task");
  if (!tagged(block, COMMENT)) return asChild("tagged");

  const parentId = block["parent-id"];
  const thread = parentId ? (await getBlocks(access, alias, pat, graphId, [parentId], "outline")).get(parentId.toLowerCase()) : undefined;
  if (!thread || !tagged(thread, COMMENTS)) {
    notes.push("this comment is not in a comment thread (its parent isn't a Comments block), so the reply goes under it as a child block");
    return asChild("tagged");
  }
  const onId = thread["parent-id"];
  const onPage = onId !== undefined && pageId !== undefined && onId.toLowerCase() === pageId.toLowerCase();
  const last = await getBlocks(access, alias, pat, graphId, [onId, pageId].filter((i): i is string => i !== undefined), "summary");
  const on = onId && !onPage ? last.get(onId.toLowerCase()) : undefined;
  return withNote({
    kind: "comment",
    block: blockPart,
    page: pageOf(last),
    thread: { uuid: thread.uuid, outline: thread.markdown ?? null, truncated: thread.truncated ?? false },
    commented: on ? { uuid: on.uuid, title: on.title } : null,
    "range-thread": onPage ? true : null,
    reply: { tool: "insert_block_children", "target-id": thread.uuid, properties: { Tags: [COMMENT] }, marker: REPLY_MARKER },
    after: after(block.uuid, STATUS_PROPERTY, ANSWERED),
  });
}

/** Registers get_mention. Each call leaves one `kind = 'read'` audit row, `ok` or `error`. */
export function registerMentionTool(server: McpServer, access: GraphAccess, onSuccess: OnSuccess, audit: AuditContext): void {
  server.registerTool(
    TOOL,
    {
      description: MENTION_DESCRIPTION,
      inputSchema: z.object({
        graph: z.string().regex(new RegExp(ALIAS_PATTERN)).describe(GRAPH_PARAM_DESCRIPTION),
        "block-id": z.string().regex(UUID).describe("The mention's block UUID: the comment or block given the agent tag, or the task"),
      }),
      annotations: annotationsFor(TOOL),
    },
    ({ graph: alias, "block-id": blockId }) =>
      runTool(TOOL, alias, () =>
        withCallGraphs(async () => {
          let status: "ok" | "error" = "error";
          try {
            const graph = await resolveGraph(access, alias, false);
            const mention = await readMention(access, alias, graph.pat, graph.graphId, blockId, graph.mentionTag);
            // One D1 row read by primary key (none on a miss).
            const record = await mentionRecord(access.env.DB, graph.graphId, blockId);
            const answer = {
              graph: alias,
              "agent-tag": graph.mentionTag,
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
