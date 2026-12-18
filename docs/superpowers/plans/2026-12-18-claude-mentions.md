# Plan: Claude mentions, stages 2 and 3 (LC-144)

Spec: `docs/superpowers/specs/2026-12-18-claude-mentions-design.md`. Branch `feat/claude-mentions`. One commit per stage, each test-first and gated by `scripts/check.sh`.

## Stage 2: `get_mention` (reply side)

Files: `connector/src/tools/mentions.ts` (new), `connector/test/mentions.test.ts` (new), `src/mcp.ts`, `src/tools/spec.mjs`, `src/tools/handwritten.ts`, `tools-manifest.json`, README §11.8.

1. Test first, through `mcpHandler` on real D1 with a stubbed `SYNC` that serves `getBlocks` from a small fixture graph (a page, a commented block, a Comments block with two comments, a range thread at the page's top level, a Todo task assigned to the agent page, a plain block) and records each request:
   - a comment: kind, block, page, thread outline, commented block, `range-thread: null`, reply target the Comments block with the Comment tag; 3 sync requests;
   - a range thread at the top of a page: `range-thread: true`, `commented: null`;
   - a comment whose parent isn't tagged Comments: thread, commented and reply null, with a note;
   - a task: status, assignee, its outline (earlier replies), reply target the task; 2 sync requests;
   - a plain block: kind `other`, reply null;
   - a block the server reports missing: refused, naming the UUID; a malformed UUID refused before any request;
   - one `kind = 'read'` audit row per call;
   - contract: hand-written, READ, first line at most 100 characters, in the manifest once, `connector_help` has the paragraph.
2. See them fail (module missing).
3. Write `mentions.ts`: three `getBlocks` reads (the block with `view=outline`; then the parent with `view=outline` for a comment or the page for a task or other; then the thread's parent and the page, deduplicated). Copy named fields only.
4. Register in `src/mcp.ts`; add to `HANDWRITTEN_TOOLS`, `ANNOTATIONS` (READ) and `FIRST_LINES`; add `MENTION_HELP` to `CONNECTOR_HELP`; run `npm --prefix connector run update:manifest`; README §11.8 entry.
5. Gate, commit `feat(connector): get_mention reads a Claude mention and says where to reply`.

## Stage 3: firing (D1 record, routine fire, feeds)

Files: `connector/migrations/0009_agent_mentions.sql`, `src/mentions/fire.ts` (new), `src/mentions/entrypoint.ts` (new, the `Mentions` WorkerEntrypoint), `src/index.ts` (export it), `src/graphs.ts` (`mentions` column), `src/wizard/routes.ts` and `views.ts` (the box and two actions), `src/tools/mentions.ts` (`state` from D1), `src/env.d.ts` or the Env type (two optional secrets), tests `connector/test/mentions-fire.test.ts` and wizard cases.

1. Migration 0009 as the spec has it, with its cost comment; the CHECKs use OR chains.
2. Tests first, real D1, fetch injected (never the network):
   - switch off, graph unknown, URL or token missing or malformed: refused, naming the variable and never its value; nothing written, no fetch;
   - validation: more than 50, a bad UUID, a bad kind, a duplicate within the call, each naming its entry;
   - 200: rows `fired` with session id and URL; the request carries the bearer token, `anthropic-version`, a body with only the alias and `kind uuid` lines;
   - batching: 23 mentions make 3 fetches (10, 10, 3);
   - duplicate: a second delivery of the same block fires nothing and counts `already`;
   - 429 with Retry-After and 503 without: the batch and the rest are deleted, `deferred` and `retry-after` set, so the next delivery fires them;
   - 401 and 404: the batch `failed` with the status, the rest deleted, no further fetch;
   - 500, a thrown fetch and a timeout: the batch stays `firing`, the rest deleted, no further fetch;
   - cost: rows read and written per mention and per batch, pinned from D1 meta;
   - the `Mentions` entrypoint calls the same function (thin; tested by calling `deliver`);
   - wizard: the box shows the switch, what to set when the secrets are missing, the last 10 records; the switch and the fire form need the owner session and CSRF; the fire form reports the result.
   - `get_mention` gains `state`, `fired-at` and `session-url` (1 more D1 row read).
3. Implement, gate, commit `feat(connector): fire a Claude Code routine once per mention`.

## Docs

README: §11.8 (`get_mention`), a new §11.13 *Claude mentions* (secrets, routine and its prompt, the switch, the stage 1 hand test, what stage 4 adds), and the secrets list in §11.4. `connector_help` gets the reply paragraph. The Logseq skill note goes in the final report for the PR body.
