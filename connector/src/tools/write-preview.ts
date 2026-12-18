/**
 * LC-42 stage 1: a write preview with Apply / Cancel through MCP elicitation
 * (docs/superpowers/specs/2026-12-18-write-preview-elicitation-design.md). A destructive tool whose
 * caller declares form elicitation dry-runs first, shows the dry run in a form, and writes only on
 * Apply, refusing when the dry run changed in between. Every other caller sees no change.
 */
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";
import settings from "../../../config/settings.json";
import { ConfigError } from "../config";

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
