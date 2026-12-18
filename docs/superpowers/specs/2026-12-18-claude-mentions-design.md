# Claude mentions: reply side and firing (LC-144, stages 2 and 3)

Date: 2026-12-18. Issue: LC-144, *@claude and assigned tasks via a trigger on save*. Spike: `docs/spikes/2026-12-18-claude-mentions-trigger-on-save.md` (on the LC-141 branch; its stages 1–2 are this spec's stages 2–3).

## 1. Goal

When the owner gives a comment the agent tag (`#Claude`), or assigns a Todo task to the agent, a Claude Code routine should start, read the request through the connector and answer in the same thread. This spec covers the two connector halves:

- **Stage 2, reply side.** What the routine needs to read one mention and post its reply.
- **Stage 3, firing side.** How the connector records each mention once and fires the routine.

Out of scope: stage 1 (the owner's hand test, no code) and stage 4 (the sync-server patch that detects mentions on save). This spec leaves stage 4 a single call into the connector.

### 1.1 The trigger: the agent tag

Revised on 2026-12-18 with the owner, replacing "a comment that links the agent page". The rule:

- **Main route: a comment given the agent tag.** The owner types `#Claude` in a comment; `#Cl` autocompletes in the app. The tag's name is a per-graph setting (default `Claude`) in the wizard's mentions box, so the owner can pick another word, say `ask`.
- **A block outside a comment thread** given the tag also asks. The answer goes under it as a child block.
- **Second route: a Todo task assigned to the agent** (its Assignee is the page named after the tag), as before.
- **Only adding the tag asks.** After replying, the routine sets `claude-status: answered` on the block. `claude-status` is a property of the agent tag (choices `open` and `answered`), so the tag's page lists every ask as a table with its status. Editing an answered comment never asks again (the D1 record already holds the block, and stage 4 looks only for the tag being added); a follow-up is a new comment with the tag.
- **Replies** are new comments in the same thread, starting `🤖 Claude:`.

Why a tag rather than a page link:

- The `#` picker is the app's own quick entry, on desktop and mobile, and the tag shows as a chip, so it's clear the block asks Claude. A `[[Claude]]` link reads like any other reference and is easy to add by accident when writing about Claude.
- A tag is a class, so it can carry `claude-status`, and the tag's page becomes the list of asks and their status without a query.
- Detection is exact. A tag is a `:block/tags` datom with the tag's id; a link is a `:block/refs` entry, which also changes when the owner edits other text in the block.
- The owner can rename the word without a code change, and a word other than the default doesn't collide with notes about Claude.

## 2. Stage 2: reply side

### 2.1 `get_mention` (new hand-written read tool)

`get_mention(graph, block-id)` returns, for one block:

- `agent-tag`: the graph's agent tag (the setting, default `Claude`).
- `kind`: `comment` (tagged Comment and the agent tag, inside a Comments block), `tagged` (given the agent tag anywhere else, including a Comment-tagged block outside a thread, with a note saying so) or `task` (tagged Task, assigned to the page named after the agent tag). Anything else is refused after the first read: `not a mention: <uuid> is not tagged #Claude and is not a task assigned to Claude`. The tag is matched by title, case ignored, because a user tag's ident is generated.
- `block`: uuid, title, tags (titles), `claude-status` (`open`, `answered` or null) for a block with the agent tag, status and assignee for a task. An answered block gets a note that it needs no reply.
- `page`: uuid and title.
- For a comment: `thread` (the Comments block: uuid and its comments as an outline), `commented` (the block the thread is on: uuid and title) and `range-thread` (true when the thread sits beside several blocks; then `commented` is null, see 2.3).
- `reply`: where and how to answer. For a comment, `target-id` is the Comments block, with `properties: {"Tags": ["logseq.class/Comment"]}`, for `insert_block_children`. For a tagged block or a task, `target-id` is the block itself.
- `after`: what to set once the reply is posted, with `set_block_property`: `claude-status` `answered` on the asking block, or a task's Status `Done`.
- `state`: the connector's record of this mention (`firing`, `fired`, `failed` or null when it never fired), with `fired-at` and `session-url`. Added with stage 3, which creates the table.

It reads through existing routes only: `getBlocks` for the block and its parent (one call), `getBlocks` with `view=outline` for the thread, and `getBlocks` for the commented block and the page (one call). That is 2 sync requests for a tagged block or task and 3 for a block tagged Comment, plus 1 D1 row for `state`. The agent tag comes from the graph row the call already reads, so it costs nothing more. It refuses a block that isn't on the graph (404 from the server, named), and passes on whatever the server leaves out for Private content (LC-145 tracks the reads by UUID).

### 2.2 Posting the reply

No new write tool. The routine posts with the existing `insert_block_children` (target the Comments block, `properties: {"Tags": ["logseq.class/Comment"]}`, title starting with the marker `🤖 Claude:`) or, for a tagged block or a task, writes under the block. Then it sets `claude-status` to `answered` (or the task's Status) with `set_block_property`. The semantic API refuses only Logseq's private tags, and Comment isn't one, so the write is accepted (spike §5). Whether the app shows it in the thread is the stage 1 hand test's question.

### 2.3 What needs stage 4

A range thread (one thread over several blocks) names its blocks in `logseq.property.comments/blocks`, which patch 0002 hides from every read. `get_mention` reports `range-thread: true` and `commented: null` until a patch exposes that property for this tool. Stage 4 needs that read anyway.

## 3. Stage 3: firing side

### 3.1 Storage (migration 0009)

```sql
CREATE TABLE agent_mentions (
  graph_id TEXT NOT NULL,
  block_uuid TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind = 'comment' OR kind = 'tagged' OR kind = 'task'),
  state TEXT NOT NULL CHECK(state = 'firing' OR state = 'fired' OR state = 'failed'),
  created_at INTEGER NOT NULL,
  fired_at INTEGER,
  session_id TEXT,
  session_url TEXT,
  error TEXT,
  PRIMARY KEY (graph_id, block_uuid)
) WITHOUT ROWID;
CREATE INDEX agent_mentions_recent ON agent_mentions(graph_id, created_at);
ALTER TABLE graphs ADD COLUMN mentions INTEGER NOT NULL DEFAULT 0 CHECK(mentions = 0 OR mentions = 1);
ALTER TABLE graphs ADD COLUMN mention_tag TEXT NOT NULL DEFAULT 'Claude' CHECK(length(mention_tag) >= 1 AND length(mention_tag) <= 64);
```

`graphs.mention_tag` is the agent tag's name. `GraphStore.resolve` reads it from the row every tool call already reads.

The primary key is what makes a mention fire at most once: the connector inserts the row as `firing` before it calls Anthropic (`INSERT … ON CONFLICT DO NOTHING`), and a conflict means it already fired or is firing. `graphs.mentions` is the per-graph switch, off by default; the owner turns it on in the wizard, and no MCP tool can.

### 3.2 `deliverMentions(env, graphId, mentions, now)`

The one entry point both feeds call (`src/mentions/fire.ts`):

1. Read the graph row by `graph_id` (1 row). Refuse when the graph isn't connected, the switch is off, or `ROUTINE_FIRE_URL` / `ROUTINE_FIRE_TOKEN` are missing or malformed (the error names the variable, never the value).
2. Validate each mention: a block UUID and `kind` `comment`, `tagged` or `task`; at most 50 per call. A bad entry refuses the whole call, naming it (`mentions[2]: kind must be comment, tagged or task`).
3. Insert each as `firing` in one batch; keep the rows the insert created (a duplicate is reported as `already`).
4. Fire in batches of up to 10 UUIDs: `POST` to `ROUTINE_FIRE_URL` with `Authorization: Bearer <token>`, `anthropic-version: 2023-06-01`, body `{"text": …}`. The text names the graph alias and lists `kind uuid` lines only, never graph text.
5. On 200, mark the batch `fired` with `session_id`, `session_url` and `fired_at`.
6. On 429 or 503, delete the batch's rows so a later delivery can fire them, stop, and return `retry-after` (seconds, from the header, else 60).
7. On 400, 401, 403 or 404, mark the batch `failed` with the status and stop: the routine is paused, gone or its token revoked, and firing the rest would fail the same way. The remaining batches' rows are deleted, so they fire once the owner fixes it.
8. On 500, a network error or a timeout (10 s), leave the batch at `firing` with the reason in `error`, and delete the remaining batches' rows. Whether a session started is unknown, and a duplicate session is worse than a missed reply, so nothing retries it; the wizard lists it.

It returns `{fired, already, failed, deferred, unknown, retry-after?, sessions: [url…], error?}`; `error` names the status or failure, never the URL or token.

### 3.3 Feeds

- **Stage 4 (later): a service binding.** The connector exports `Mentions`, a `WorkerEntrypoint` with `deliver(graphId, mentions)`, which calls `deliverMentions`. Only a Worker bound to it can call it; it has no URL.
- **Now: the owner's form.** The wizard's graph section gets a *Claude mentions* box with the switch, the agent tag's name (one word of 1–64 characters, without spaces, `#`, `[`, `]` or commas, so `#name` types it; a bad name is refused naming the field), the routine's last fires (state, time, session link) and a *Fire for these blocks* form (block UUIDs and a kind). It runs `deliverMentions` behind the owner session and CSRF check, like every other wizard form. Its actions are `POST /graphs/<alias>/mentions` (the switch) and `POST /graphs/<alias>/fire`. This is the stage 1 hand test from the connector, and the way to re-fire a mention by hand after a failure (after deleting its row).
- **Not now: the change-feed cron.** Polling `listBlockChanges` each minute costs about 1,440 sync requests a day per enabled graph whether or not anyone mentions Claude, needs a new cursor in D1, and only runs while semantic search is on. It stays the spike's fallback (stage 5).

### 3.4 Secrets and settings

- `ROUTINE_FIRE_URL`: the URL the routine's API trigger shows (`https://api.anthropic.com/v1/claude_code/routines/trig_…/fire`). Checked against that shape.
- `ROUTINE_FIRE_TOKEN`: the token shown once with it (`sk-ant-oat01-…`). Kept in the `production` environment and pushed as a Worker secret, never committed or logged.
- Both are optional: without them the connector works as before, and the mentions box says what to set.

### 3.5 What stage 4 checks

Stage 4's sync-server check becomes: **the agent tag was added to a block in an app tx.** In `handle-tx-batch!`, for a tx the app sent (not one the semantic API wrote), look for an added `:block/tags` datom whose value is the tag entity named by the graph's setting. Its block is the mention: kind `comment` when the block is also tagged Comment, else `tagged`. A task is a mention when an added `:logseq.property/assignee` datom names the agent's page on a Todo task. Removing or keeping the tag, and any other edit to the block, is not a trigger, so editing an answered comment doesn't fire again; the D1 primary key stops a second fire of the same block anyway. The connector's replies are semantic-API writes, so they never trigger.

Stage 4 must also fix a deferred delete that can lose a mention. When delivery A holds a block as `firing` and delivery B of the same block arrives meanwhile, B counts it as `already`; if A's fire then answers 429 or 503, A deletes the row, so the block never fires. While the wizard is the only feed the owner sees the 429 and fires again, but an automatic feed must not drop the repeat (README §11.13, *How a fire ends*).

For in-thread replies stage 4 still needs patch 0002 to expose the commented block and the thread: a range thread names its blocks in `logseq.property.comments/blocks`, which patch 0002 hides from every read (2.3).

## 4. Cost (Free plan)

Measured from D1 meta (`test/mentions-fire.test.ts`): a delivery reads 1 row (the graph); each new mention's insert writes 2 (the row and its `agent_mentions_recent` entry) and reads none, and each batch's update reads 2 and writes 1 per mention. So per fired mention 2 rows read and 3 written, plus one fetch per 10 mentions. A repeat delivery reads 1 row and writes none. Idle: nothing. `get_mention`: 2–3 sync requests and 1 D1 row read. The wizard's mentions list reads at most 10 rows per graph with the switch on (the index gives the newest rows first), and none for a graph with it off. No KV, Vectorize or Workers AI.

## 5. Safety

- The fire text carries UUIDs only, so a leaked token or a crafted comment can't put text into the routine's instructions; the routine reads everything through the connector.
- The routine should reach the connector with a `write-no-delete` service token and only the Logseq connector (README's routine set-up). Whether a routine's environment can carry that token is the stage 1 hand test's second check.
- Loops: stage 4 detects only app edits, and the primary key stops a second fire of the same block either way.

## 6. Contract with Claude

`get_mention` is a new tool: description, first line, `connector_help` (one paragraph on answering a mention: the agent tag, the reply, then `claude-status`), `tools-manifest.json` and README §11.8 and §11.13. No existing tool changes. The owner's Logseq skill needs a note: a block tagged with the agent tag asks Claude, `claude-status` records whether it was answered, and the skill should never add the agent tag itself (that would ask the routine).
