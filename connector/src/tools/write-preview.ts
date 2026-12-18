/**
 * LC-42 stage 1: a write preview with Apply / Cancel through MCP elicitation
 * (docs/superpowers/specs/2026-12-18-write-preview-elicitation-design.md). A destructive tool whose
 * caller declares form elicitation dry-runs first, shows the dry run in a form, and writes only on
 * Apply, refusing when the dry run changed in between. Every other caller sees no change.
 */
import {
  CLIENT_CAPABILITIES_META_KEY,
  type CallToolResult,
  type InputRequiredResult,
  PROTOCOL_VERSION_META_KEY,
  type RequestStateCodec,
  type ServerContext,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
} from "@modelcontextprotocol/server";
import settings from "../../../config/settings.json";
import { type AuditContext, auditRefusal, audited } from "../audit/log";
import { ConfigError } from "../config";
import { ToolError, requestScope, resolveGraph } from "./common";
import { type OnSuccess, capWriteResult, describeWrite, resultJson, takeReason } from "./readable";
export { WRITE_PREVIEW_HELP, WRITE_PREVIEW_HINT } from "./write-preview-text";

/** The tools that preview, and where each takes its dry run (as in DRY_RUN_TOOLS): spec §2. */
export const PREVIEW_TOOLS: Readonly<Record<string, "query" | "body">> = {
  delete_page: "query",
  delete_tag: "query",
  delete_property: "query",
  delete_blocks: "body",
};

export type WritePreviewMode = "deletes" | "off";

const SETTING: unknown = (settings as { connector?: { writePreview?: unknown } }).connector?.writePreview;

/**
 * The write-preview setting: the WRITE_PREVIEW variable when set, else `connector.writePreview` in
 * config/settings.json, else "deletes". Throws on any other value, naming the variable, so a typo
 * never silently drops the preview.
 */
export function writePreviewMode(env: { WRITE_PREVIEW?: string }): WritePreviewMode {
  const raw = env.WRITE_PREVIEW ?? SETTING ?? "deletes";
  if (raw === "deletes" || raw === "off") return raw;
  const name = env.WRITE_PREVIEW !== undefined ? "WRITE_PREVIEW" : "connector.writePreview";
  throw new ConfigError(`${name} must be "deletes" or "off"`);
}

const FIRST_MODERN = "2026-07-28";

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * Whether the request is 2026-07-28 era and its envelope declares form elicitation: `elicitation.form`,
 * or a bare `elicitation: {}`, which the SDK also counts as form. `elicitation: {url: {}}` alone does
 * not. A 2025-era request has no envelope, so it never qualifies.
 */
export function declaresFormElicitation(ctx: { mcpReq: { envelope?: unknown } }): boolean {
  const envelope = record(ctx.mcpReq.envelope);
  const version = envelope?.[PROTOCOL_VERSION_META_KEY];
  if (typeof version !== "string" || version < FIRST_MODERN) return false;
  const elicitation = record(record(envelope?.[CLIENT_CAPABILITIES_META_KEY])?.elicitation);
  if (elicitation === undefined) return false;
  return elicitation.form !== undefined || elicitation.url === undefined;
}

/** The form's key in `inputRequests` and `inputResponses`. */
export const CONFIRM_KEY = "confirm";
/** How long a preview's approval stays valid. A form is answered in about 90 s. */
export const PREVIEW_TTL_SECONDS = 300;
/** The most characters a form's message may hold (spec §5; shown as plain text). */
export const MESSAGE_LIMIT = 4000;

/**
 * What a preview's signed `requestState` holds (spec §5). The client can read it, so it holds digests,
 * not content. Never applied: the write always uses the retried call's own arguments.
 */
export interface PreviewState {
  v: 1;
  tool: string;
  alias: string;
  /** SHA-256 of the call's arguments, keys sorted. */
  args: string;
  /** SHA-256 of the dry-run response, keys sorted. */
  fingerprint: string;
}

/** JSON with every object's keys sorted, so the same value always gives the same text. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const obj = record(value);
  if (obj) {
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const digestOf = (value: unknown): Promise<string> => sha256(stableJson(value));

/** The request scope as the approval is bound to it: OAuth, or the service token's name. */
function scopeKey(): string {
  const scope = requestScope.getStore();
  if (scope === undefined) throw new Error("no request scope: refusing to bind a preview outside an MCP request");
  return scope.kind === "oauth" ? "oauth" : `service:${scope.name}`;
}

/** The label the preview's HMAC key is derived under, so it never reuses GRAPH_TOKEN_KEY itself. */
const KEY_LABEL = "logseq-connector/write-preview/requestState/v1";
const codecs = new Map<string, Promise<RequestStateCodec<PreviewState>>>();

/**
 * The codec that signs and checks a preview's `requestState`: HMAC-SHA256 under a key derived from
 * GRAPH_TOKEN_KEY with KEY_LABEL, bound to the request scope, valid PREVIEW_TTL_SECONDS. One per key.
 */
export function previewCodec(env: { GRAPH_TOKEN_KEY: string }): Promise<RequestStateCodec<PreviewState>> {
  let codec = codecs.get(env.GRAPH_TOKEN_KEY);
  if (!codec) {
    codec = (async () => {
      const raw = new TextEncoder().encode(env.GRAPH_TOKEN_KEY);
      const base = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const key = new Uint8Array(await crypto.subtle.sign("HMAC", base, new TextEncoder().encode(KEY_LABEL)));
      return createRequestStateCodec<PreviewState>({ key, ttlSeconds: PREVIEW_TTL_SECONDS, bind: () => scopeKey() });
    })();
    codecs.set(env.GRAPH_TOKEN_KEY, codec);
  }
  return codec;
}

/** For `ServerOptions.requestState.verify`: a state that fails answers -32602 before any handler runs. */
export function previewVerify(env: { GRAPH_TOKEN_KEY: string }): (state: string, ctx: ServerContext) => Promise<PreviewState> {
  return async (state, ctx) => (await previewCodec(env)).verify(state, ctx);
}

/** Whether the call is itself a dry run, where its tool takes one. */
function isDryRunCall(tool: string, args: Record<string, unknown>): boolean {
  return PREVIEW_TOOLS[tool] === "body" ? record(args.body)?.["dry-run"] === true : args["dry-run"] === true;
}

/** `args` with the dry run set where the tool takes it. */
export function withDryRun(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  return PREVIEW_TOOLS[tool] === "body" ? { ...args, body: { ...record(args.body), "dry-run": true } } : { ...args, "dry-run": true };
}

/** What the preview needs from the tool path. */
export interface PreviewContext {
  env: { WRITE_PREVIEW?: string; GRAPH_TOKEN_KEY: string };
  audit: AuditContext;
  onSuccess: OnSuccess;
}

/**
 * Whether this call goes through the preview (spec §3). A retry that carries a preview's state always
 * does, whatever the gate says now, so an answer is never applied without its check.
 */
export async function previewApplies(preview: PreviewContext, tool: string, alias: string, args: Record<string, unknown>, ctx: ServerContext): Promise<boolean> {
  if (!Object.hasOwn(PREVIEW_TOOLS, tool)) return false;
  if (ctx.mcpReq.requestState() !== undefined) return true;
  if (writePreviewMode(preview.env) === "off" || isDryRunCall(tool, args) || !declaresFormElicitation(ctx)) return false;
  // A graph that refuses this caller's deletes, or the write at all, refuses as today, not after a form.
  try {
    return (await resolveGraph(preview.audit.access, alias, true)).deletesRefusedBy === undefined;
  } catch {
    return false;
  }
}

const NOUN: Record<string, string> = { delete_page: "page", delete_tag: "tag", delete_property: "property", delete_blocks: "blocks" };

/** The form's text: what the dry run says would go, its counts, and what each answer does. */
export function previewMessage(tool: string, response: Record<string, unknown> | undefined, summary: string): string {
  const title = typeof response?.title === "string" ? ` "${response.title}"` : "";
  const head = tool === "delete_blocks" ? "Delete these blocks?" : `Delete ${NOUN[tool]}${title}?`;
  const counts = Object.entries(response ?? {})
    .filter(([key, value]) => typeof value === "number" && key !== "dry-run")
    .map(([key, value]) => `${key}: ${value}`);
  const lines = [head, ""];
  if (summary !== "") lines.push(summary, "");
  if (counts.length > 0) lines.push(`Counts: ${counts.join(", ")}`, "");
  lines.push("Apply deletes what is listed above; Cancel writes nothing. If what this preview shows changes before you answer, nothing is deleted.");
  const text = lines.join("\n");
  if (text.length <= MESSAGE_LIMIT) return text;
  const tail = `\n[cut: the preview had ${text.length} characters]\n${lines[lines.length - 1]}`;
  return text.slice(0, MESSAGE_LIMIT - tail.length) + tail;
}

const SCHEMA = {
  type: "object",
  properties: { apply: { type: "boolean", title: "Apply this delete", default: true } },
} as const;

type Handler = (args: Record<string, unknown>) => Promise<CallToolResult>;

/**
 * Logs `message` as a refused row and throws it, ending with the entry line, as a refusal Claude
 * reads (runTool answers a ToolError as an error result).
 */
async function refuse(preview: PreviewContext, tool: string, alias: string, args: Record<string, unknown>, message: string): Promise<never> {
  const id = await auditRefusal(preview.audit, tool, alias, args, message);
  throw new ToolError(`${message}\nLogged as audit entry ${id}`, "refused");
}

/**
 * One previewed call (spec §5). Round 1 dry-runs through the audited path and asks; round 2 checks the
 * state was minted for this call, writes nothing unless the answer is Apply, and on Apply re-runs the
 * dry run inside the audited write, refusing when its fingerprint changed.
 */
export async function runPreviewed(
  preview: PreviewContext,
  tool: string,
  alias: string,
  args: Record<string, unknown>,
  ctx: ServerContext,
  handler: Handler,
): Promise<CallToolResult | InputRequiredResult> {
  const state = ctx.mcpReq.requestState<PreviewState>();
  if (state === undefined) {
    let raw: CallToolResult | undefined;
    const dry = await audited(preview.audit, tool, alias, withDryRun(tool, args), async (rest) => (raw = await handler(rest)));
    preview.onSuccess(tool, alias, { reason: dry.reason, targets: dry.targets });
    const response = record(raw === undefined ? undefined : resultJson(raw));
    const requires = Array.isArray(response?.requires) ? response.requires.filter((r): r is string => typeof r === "string") : [];
    if (requires.length > 0) {
      const counts = Object.entries(response ?? {}).filter(([k, v]) => typeof v === "number" && k !== "dry-run").map(([k, v]) => `${k}: ${v}`);
      await refuse(
        preview,
        tool,
        alias,
        args,
        `not deleted: the dry run says this delete needs ${requires.join(", ")} set to true${counts.length > 0 ? ` (${counts.join(", ")})` : ""}; call again with ${requires.length > 1 ? "them" : "it"} only if the owner agrees. Nothing was written`,
      );
    }
    const { rest } = takeReason(args);
    // The summary without its Reason line: the form shows what goes, not why Claude asked.
    const summary = describeWrite(tool, raw as CallToolResult, undefined, withDryRun(tool, rest)).summary;
    const codec = await previewCodec(preview.env);
    const requestState = await codec.mint(
      { v: 1, tool, alias, args: await digestOf(args), fingerprint: await digestOf(response ?? null) },
      ctx,
    );
    const message = previewMessage(tool, response, summary);
    return inputRequired({ inputRequests: { [CONFIRM_KEY]: inputRequired.elicit({ message, requestedSchema: SCHEMA }) }, requestState });
  }

  if (state.v !== 1 || state.tool !== tool || state.alias !== alias || state.args !== (await digestOf(args))) {
    await refuse(preview, tool, alias, args, "not deleted: the approval was for a different call (its tool, graph or arguments differ); nothing was written. Call again to preview this one");
  }
  const answer = inputResponse(ctx.mcpReq.inputResponses, CONFIRM_KEY);
  // Fail closed: only accept with `apply` true or absent (the schema's default) deletes. A value the
  // form can't give ("false", 0, null) is refused, not read as truthy or falsy.
  const apply = answer.kind === "elicit" ? record(answer.content)?.apply : undefined;
  const why =
    answer.kind !== "elicit"
      ? "closed with no answer"
      : answer.action === "cancel"
        ? "cancelled"
        : answer.action !== "accept" || apply === false
          ? "declined"
          : apply !== undefined && apply !== true
            ? `answered with a value the form cannot give (apply was ${JSON.stringify(apply)}, not true or false)`
            : null;
  if (why !== null) {
    const message = `Not deleted: the preview was ${why}; nothing was written`;
    const id = await auditRefusal(preview.audit, tool, alias, args, message);
    return { content: [{ type: "text", text: `${message}.\nLogged as audit entry ${id}` }] };
  }
  const applied = await audited(preview.audit, tool, alias, args, async (rest) => {
    const again = await handler(withDryRun(tool, rest));
    if ((await digestOf(record(resultJson(again)) ?? null)) !== state.fingerprint) {
      throw new ToolError(
        "not deleted: the graph changed since the preview (the dry run now gives a different result); nothing was written. Call again to preview it as it is now",
        "refused",
      );
    }
    return handler(rest);
  });
  preview.onSuccess(tool, alias, { reason: applied.reason, targets: applied.targets });
  return capWriteResult(applied.result);
}
