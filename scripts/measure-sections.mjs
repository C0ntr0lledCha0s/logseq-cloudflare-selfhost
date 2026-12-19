#!/usr/bin/env node
// Usage: measure-sections.mjs
// Env: CLOUDFLARE_API_TOKEN (D1 Read), CLOUDFLARE_ACCOUNT_ID, CONNECTOR_D1_DATABASE_ID.
// Plan step 0 of the section-level semantic embeddings (spec 2026-12-03, section 5.1): reads the
// semantic index's stored block rows from the connector's D1 database (read-only, through the D1
// REST query API), runs the connector's own section builder over each page, and prints counts only:
// per graph, then the total sections against the stop line. It never prints a graph id, page or
// block uuid, title or text; graphs are labelled "graph 1", "graph 2" by descending rows. Each
// graph's rows are paged by the (graph_id, block_uuid) unique index, so the run reads about one row
// per stored block. Exits 2 when a variable is missing, 1 when the total is over the stop line or a
// query failed.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSections, SECTION_PAGE_ROWS } from "../connector/src/semantic/sections.ts";

/** Sections across all graphs above which the build stops for a decision (spec section 5.1). */
export const STOP_LINE = 6500;
/** Rows per D1 query. */
export const PAGE_ROWS = 1000;

const API = "https://api.cloudflare.com/client/v4";
const VARIABLES = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CONNECTOR_D1_DATABASE_ID"];

// semantic_state's primary key: one row per graph.
const GRAPHS_SQL = "SELECT graph_id FROM semantic_state";
// The semantic_blocks_graph_block unique index (graph_id, block_uuid): a keyset page, no OFFSET scan.
const ROWS_SQL =
  "SELECT block_uuid, page_uuid, page_title, breadcrumb, text FROM semantic_blocks " +
  `WHERE graph_id = ? AND block_uuid > ? ORDER BY block_uuid LIMIT ${PAGE_ROWS}`;

const number = (n) => n.toLocaleString("en-US");
const percent = (part, whole) => `${whole ? ((100 * part) / whole).toFixed(1) : "0.0"}%`;

/** The variables the script needs that `env` doesn't set. */
export function missingVariables(env) {
  return VARIABLES.filter((name) => !env[name]);
}

async function query({ env, fetch }, sql, params) {
  const response = await fetch(`${API}/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/d1/database/${env.CONNECTOR_D1_DATABASE_ID}/query`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ sql, params }),
  });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    // Reported below by status.
  }
  const messages = body?.errors?.map((e) => e.message).join("; ") ?? "";
  if (response.status === 403) {
    throw new Error(`D1 query failed: HTTP 403. The token needs the D1 Read permission (Account → D1 → Read). ${messages}`.trim());
  }
  if (!response.ok || body?.success === false || !Array.isArray(body?.result?.[0]?.results)) {
    throw new Error(`D1 query failed: HTTP ${response.status} ${messages}`.trim());
  }
  return body.result[0].results;
}

/** One graph's counts, from its rows grouped by page. */
function graphCounts(rows) {
  const pages = new Map();
  for (const r of rows) {
    const list = pages.get(r.page_uuid);
    if (list) list.push(r);
    else pages.set(r.page_uuid, [r]);
  }
  const perPage = [];
  let chunks = 0;
  let split = 0;
  let cut = 0;
  let largest = 0;
  let over = 0;
  for (const list of pages.values()) {
    const built = buildSections(
      list[0].page_title,
      list.map((r) => ({ uuid: r.block_uuid, breadcrumb: JSON.parse(r.breadcrumb), text: r.text })),
    );
    perPage.push(built.length);
    chunks += built.length;
    split += built.filter((c) => c.split).length;
    cut += built.filter((c) => c.cut).length;
    largest = Math.max(largest, list.length);
    if (list.length > SECTION_PAGE_ROWS) over += 1;
  }
  perPage.sort((a, b) => a - b);
  const p95 = perPage.length ? perPage[Math.ceil(0.95 * perPage.length) - 1] : 0;
  return { rows: rows.length, pages: pages.size, sections: chunks, max: perPage.at(-1) ?? 0, p95, largest, split, cut, over };
}

/**
 * Reads every graph's rows and returns the report and the exit code (1 over the stop line). Pages
 * over SECTION_PAGE_ROWS are counted in the sections too, so the total never understates.
 */
export async function measureSections({ env, fetch = globalThis.fetch }) {
  const ctx = { env, fetch };
  const graphs = [];
  for (const { graph_id: graphId } of await query(ctx, GRAPHS_SQL, [])) {
    const rows = [];
    let after = "";
    for (;;) {
      const page = await query(ctx, ROWS_SQL, [graphId, after]);
      rows.push(...page);
      if (page.length < PAGE_ROWS) break;
      after = page.at(-1).block_uuid;
    }
    graphs.push(graphCounts(rows));
  }
  graphs.sort((a, b) => b.rows - a.rows);
  const lines = graphs.map(
    (g, i) =>
      `graph ${i + 1}: rows ${number(g.rows)}, pages ${number(g.pages)}, sections ${number(g.sections)}, ` +
      `sections per page max ${number(g.max)} p95 ${number(g.p95)}, largest page ${number(g.largest)} rows, ` +
      `split ${percent(g.split, g.sections)}, cut ${percent(g.cut, g.sections)}, ` +
      `pages over ${number(SECTION_PAGE_ROWS)} rows ${number(g.over)}`,
  );
  const total = graphs.reduce((n, g) => n + g.sections, 0);
  const over = total > STOP_LINE;
  lines.push(`total sections ${number(total)}`, `stop line ${number(STOP_LINE)}: ${over ? "over" : "under"}`);
  return { output: lines.join("\n"), code: over ? 1 : 0 };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const missing = missingVariables(process.env);
  if (missing.length) {
    console.error(`measure-sections: missing ${missing.join(", ")}`);
    process.exit(2);
  }
  try {
    const { output, code } = await measureSections({ env: process.env });
    console.log(output);
    process.exit(code);
  } catch (error) {
    console.error(`measure-sections: ${error.message}`);
    process.exit(1);
  }
}
