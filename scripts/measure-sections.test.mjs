import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSections, SECTION_PAGE_ROWS } from "../connector/src/semantic/sections.ts";
import { measureSections, STOP_LINE } from "./measure-sections.mjs";

const script = join(dirname(fileURLToPath(import.meta.url)), "measure-sections.mjs");
const TOKEN = "tok-zz-must-never-print";
const ENV = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: "acct-zz", CONNECTOR_D1_DATABASE_ID: "db-zz" };

const pad = (n) => String(n).padStart(5, "0");

/** One page's stored rows, as semantic_blocks holds them. */
function page(graph, pageNo, rows) {
  const pageUuid = `zz-page-${graph}-${pageNo}`;
  const title = `zz secret title ${graph} ${pageNo}`;
  return rows.map(([n, breadcrumb, text]) => ({
    block_uuid: `zz-block-${graph}-${pageNo}-${pad(n)}`,
    page_uuid: pageUuid,
    page_title: title,
    breadcrumb: JSON.stringify(breadcrumb),
    text,
  }));
}

function flatPage(graph, pageNo, count) {
  return page(graph, pageNo, Array.from({ length: count }, (_, i) => [i, [], `zz secret line ${graph} ${pageNo} ${i}`]));
}

/** Two example graphs: one with a page just over SECTION_PAGE_ROWS and one at it, one small. */
function fixture() {
  return {
    "zz-graph-big": [...flatPage("big", 1, SECTION_PAGE_ROWS + 1), ...flatPage("big", 2, SECTION_PAGE_ROWS)],
    "zz-graph-small": page("small", 1, [
      [0, [], "zz secret Meetings"],
      [1, ["zz secret Meetings"], "zz secret decision one"],
      [2, ["zz secret Meetings"], "zz secret decision two"],
      [3, ["zz secret Meetings"], "zz secret decision three"],
    ]),
  };
}

/** A fetch serving the D1 REST query API over `graphs`, recording each request. */
function fakeD1(graphs, { status = 200 } = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, ...body });
    if (status !== 200) {
      return new Response(JSON.stringify({ success: false, errors: [{ message: "Authentication error" }] }), { status });
    }
    let results;
    if (/FROM semantic_state/.test(body.sql)) {
      results = Object.keys(graphs).map((graph_id) => ({ graph_id }));
    } else {
      const [graphId, after] = body.params;
      const limit = Number(/LIMIT (\d+)/.exec(body.sql)[1]);
      results = [...(graphs[graphId] ?? [])]
        .sort((a, b) => (a.block_uuid < b.block_uuid ? -1 : 1))
        .filter((r) => r.block_uuid > after)
        .slice(0, limit);
    }
    return new Response(JSON.stringify({ success: true, result: [{ success: true, results, meta: {} }] }), { status: 200 });
  };
  return { fetch, calls };
}

function sectionsOf(rows) {
  const pages = Map.groupBy(rows, (r) => r.page_uuid);
  return [...pages.values()].reduce(
    (n, list) => n + buildSections(list[0].page_title, list.map((r) => ({ uuid: r.block_uuid, breadcrumb: JSON.parse(r.breadcrumb), text: r.text }))).length,
    0,
  );
}

test("prints counts per graph and the stop-line verdict, and no graph id, uuid, title or text", async () => {
  const graphs = fixture();
  const { fetch, calls } = fakeD1(graphs);
  const { output, code } = await measureSections({ env: ENV, fetch });
  const big = sectionsOf(graphs["zz-graph-big"]);
  const small = sectionsOf(graphs["zz-graph-small"]);
  assert.equal(small, 1);
  const lines = output.split("\n");
  assert.match(lines[0], /^graph 1: rows 6,001, pages 2, sections /);
  assert.ok(lines[0].includes(`sections ${big.toLocaleString("en-US")},`), lines[0]);
  assert.ok(lines[0].includes("largest page 3,001 rows"), lines[0]);
  assert.ok(lines[0].includes("pages over 3,000 rows 1"), lines[0]);
  assert.match(lines[1], /^graph 2: rows 4, pages 1, sections 1, sections per page max 1 p95 1, largest page 4 rows, split 0\.0%, cut 0\.0%, pages over 3,000 rows 0$/);
  assert.equal(lines[2], `total sections ${(big + small).toLocaleString("en-US")}`);
  assert.equal(lines[3], "stop line 6,500: under");
  assert.equal(code, 0);

  const secrets = [TOKEN, ...Object.keys(graphs)];
  for (const rows of Object.values(graphs)) {
    for (const r of rows) secrets.push(r.block_uuid, r.page_uuid, r.page_title, r.text);
  }
  for (const s of new Set(secrets)) assert.ok(!output.includes(s), `output holds ${s}`);
  assert.ok(!output.includes("zz"), "output holds fixture text");
  assert.equal(calls[0].url, "https://api.cloudflare.com/client/v4/accounts/acct-zz/d1/database/db-zz/query");
  assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
});

test("pages each graph's rows by block_uuid > ? with LIMIT 1000 and no OFFSET", async () => {
  const graphs = fixture();
  const { fetch, calls } = fakeD1(graphs);
  await measureSections({ env: ENV, fetch });
  const reads = calls.filter((c) => /FROM semantic_blocks/.test(c.sql));
  for (const c of reads) {
    assert.match(c.sql, /WHERE graph_id = \? AND block_uuid > \? ORDER BY block_uuid LIMIT 1000/);
    assert.doesNotMatch(c.sql, /OFFSET/i);
  }
  const big = reads.filter((c) => c.params[0] === "zz-graph-big");
  // 6,001 rows: six full pages and one of a single row, each starting after the last uuid seen.
  assert.equal(big.length, 7);
  const sorted = graphs["zz-graph-big"].map((r) => r.block_uuid).sort();
  assert.deepEqual(
    big.map((c) => c.params[1]),
    ["", ...[1, 2, 3, 4, 5, 6].map((k) => sorted[k * 1000 - 1])],
  );
  assert.equal(reads.filter((c) => c.params[0] === "zz-graph-small").length, 1);
});

test("counts a page of SECTION_PAGE_ROWS + 1 rows over the page limit and one of SECTION_PAGE_ROWS not", async () => {
  const at = { "zz-graph-at": flatPage("at", 1, SECTION_PAGE_ROWS) };
  const over = { "zz-graph-over": flatPage("over", 1, SECTION_PAGE_ROWS + 1) };
  const a = await measureSections({ env: ENV, fetch: fakeD1(at).fetch });
  const o = await measureSections({ env: ENV, fetch: fakeD1(over).fetch });
  assert.match(a.output.split("\n")[0], /pages over 3,000 rows 0$/);
  assert.match(o.output.split("\n")[0], /pages over 3,000 rows 1$/);
});

test("exits 1 and prints over when the total passes the stop line, and under at it", async () => {
  assert.equal(STOP_LINE, 6500);
  // One single-block page is one section.
  const pages = (n) => ({ "zz-graph-many": Array.from({ length: n }, (_, i) => flatPage("many", i, 1)).flat() });
  const over = await measureSections({ env: ENV, fetch: fakeD1(pages(STOP_LINE + 1)).fetch });
  assert.equal(over.code, 1);
  assert.match(over.output, /total sections 6,501\nstop line 6,500: over$/);
  const at = await measureSections({ env: ENV, fetch: fakeD1(pages(STOP_LINE)).fetch });
  assert.equal(at.code, 0);
  assert.match(at.output, /total sections 6,500\nstop line 6,500: under$/);
});

test("names the D1 Read permission on a 403, without the token", async () => {
  await assert.rejects(
    measureSections({ env: ENV, fetch: fakeD1(fixture(), { status: 403 }).fetch }),
    (error) => /D1 Read/.test(error.message) && !error.message.includes(TOKEN),
  );
});

test("exits 2 naming each missing variable, and never prints the token", () => {
  const run = (env) => spawnSync(process.execPath, [script], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
  const one = run({ CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: "acct-zz" });
  assert.equal(one.status, 2);
  assert.match(one.stderr, /missing CONNECTOR_D1_DATABASE_ID/);
  assert.ok(!`${one.stdout}${one.stderr}`.includes(TOKEN));
  const all = run({});
  assert.equal(all.status, 2);
  assert.match(all.stderr, /missing CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, CONNECTOR_D1_DATABASE_ID/);
});
