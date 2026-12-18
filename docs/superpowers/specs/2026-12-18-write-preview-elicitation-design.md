# Write preview with Apply / Cancel through MCP elicitation: design

Date: 2026-12-18
Issue: LC-42 stage 1 (write preview), following the LC-142 spike (`docs/spikes/2026-12-18-mcp-extensions-for-the-connector.md`), which recommends a form through MCP elicitation, not an MCP Apps widget.
Branch: `feat/write-preview-elicitation`, from `origin/main` at `c3a3fb7`.
Areas: connector only. No patch, no migration.

## 1. Goal

Before a destructive tool deletes anything, a person sees what the delete would remove (page, breadcrumb, snippet, counts) and answers Apply or Cancel. Only Apply writes. The answer is bound to what the person saw: if what the preview shows changed in between (its dry run gives a different result), nothing is written.

Acceptance:

1. A client that declares form elicitation on a 2026-07-28 request gets a form holding the dry run's summary, and the delete runs only after Apply.
2. If the dry run's result differs when Apply comes back, the call is refused, naming why, and nothing is written.
3. A client that does not declare elicitation (every 2025-era connection, `-p` runs, scheduled sessions, service tokens) sees today's behaviour unchanged, and the server never returns `input_required` to it (the SDK would answer 400, -32021).
4. Decline and cancel write nothing and say so. Each round goes through the same tool path, audit log and server rate limit; a declined preview is logged as a refused row.
5. The contract (descriptions, `connector_help`, the manifest, README §11.8, the skill note) says so.

## 2. Which tools get the preview first

Stage 1 covers the four tools that always delete and already declare a dry run (`DELETE_RULES` "always", `DRY_RUN_TOOLS`):

| Tool | Dry run in | What the form shows |
|---|---|---|
| `delete_page` | query | the page, its block count, first blocks, references |
| `delete_blocks` | body | each block's page, breadcrumb, snippet, descendants, references |
| `delete_tag` | query | the tag, holders, child tags, references |
| `delete_property` | query | the property, values, references |

Why these: they lose content, and claude.ai's approval card for a destructive tool shows only the raw arguments (UUIDs), so the dry run adds facts the card cannot. Left out for now:

- `delete_block` (singular) has no dry run to show or fingerprint.
- `batch_move_blocks` and `move_blocks` are not deletes (`DELETE_RULES` "never"); a later stage can add them over a size threshold.
- `delete_blank_blocks` is already dry-run first with explicit ids, by its own contract.
- Property-value removals (`delete_block_property`, `batch_delete_block_property`) have no dry run.

## 3. When the form is sent (the gate)

All of these must hold, or the call runs exactly as today:

1. The tool is one of §2's four.
2. The write-preview setting is `deletes` (§4).
3. The call is not itself a dry run.
4. The request is 2026-07-28 era (`ctx.mcpReq.envelope` carries a protocol version of 2026-07-28 or later) and its client capabilities declare `elicitation` with `form`, or a bare `elicitation: {}` (the SDK counts that as form). `elicitation: {url: {}}` alone does not count.
5. The graph allows deletes for this caller. A write-no-delete token would refuse the apply anyway, so it gets today's refusal, not a form first.

2025-era connections never qualify: the stateless handler cannot hold a server-to-client request open, and `ctx.mcpReq.elicitInput` throws on 2026-07-28 requests.

## 4. The setting, and the double prompt

`connector.writePreview` in `config/settings.json`: `"deletes"` (default) or `"off"`. A `WRITE_PREVIEW` Worker variable overrides it (used by tests, and by the owner to turn it off without a settings change). Any other value refuses the four tools' calls with a configuration error that names the variable, never silently skipping the preview.

**(call) Default on.** claude.ai shows its own approval card before a destructive tool runs, so a chat may now see two prompts: the card, then the form. The spike could not check this in the UI. The form is not a second plain "yes": it carries the dry run (what goes, how many references break), which the card cannot show, and the card disappears once a person picks "always allow" for the tool, which leaves the form as the only check. If the live check shows the pair is tiresome, set `"off"` (or a later stage can limit the form to large deletes).

## 5. The flow

Round 1 (no `requestState`):

1. Run the tool with `dry-run: true` forced, through `audited()` as any dry run is (one `dry_run = 1` audit row, its snapshot read and no snapshot kept).
2. If the dry run lists `requires` (acknowledgements the call did not give), refuse now with the flags named, logged as refused: the apply would be refused by the server, so asking first is pointless.
3. Fingerprint: SHA-256 of the dry-run response's JSON with keys sorted.
4. Return `inputRequired` with one form, `confirm`: the message is the dry run's summary (page, breadcrumb, snippet), its counts and what Apply does, cut to 4,000 characters; the schema has one boolean, `apply`, defaulting to true.
5. `requestState` is minted by the SDK's `createRequestStateCodec` (HMAC-SHA256, 5 minute expiry), keyed by a key derived from `GRAPH_TOKEN_KEY` with a fixed label, and bound to the request scope (OAuth, or the service token's name). It holds `{v, tool, alias, args digest, fingerprint}`: no content, as the client can read it.

Round 2 (the client re-sends the call with `inputResponses` and `requestState`):

1. The SDK's `requestState.verify` hook checks the MAC, expiry and binding (a bad state answers -32602 before the handler runs).
2. The state's tool, alias and digest of the arguments must match this call, or the call is refused ("the approval was for a different call").
3. Decline, cancel, a missing answer or `apply: false`: write nothing, log a refused row (`preview declined` or `preview cancelled`), and answer in plain text that nothing was deleted. Accept goes on only when `apply` is `true` or absent (the schema's default); any other value (`"false"`, `0`, `null`) is refused the same way, naming the value, since the form cannot give it.
4. Accept: run the real call through `audited()`. Inside it, before the write, re-run the dry run and compare fingerprints; on a mismatch throw a refusal (logged as refused on the same row) saying the graph changed since the preview, nothing was written, and to preview again. Otherwise send the real delete and answer as today.

Never apply what the state says: the write always uses this call's arguments, and the state only proves they were previewed.

## 6. Cost (Free plan)

Per confirmed delete, compared with today's single call:

- Worker requests: +1 (the round 1 answer and the retry are two MCP calls).
- Sync-server requests: +3 (round 1's snapshot read and dry run, round 2's dry-run re-check). Each dry run counts against the server's write rate limiter as today's dry runs do.
- D1: +2 rows written for round 1's dry-run row, and 1 row read for the gate's graph check; a decline writes 2 rows (begin and finish) and reads 1 (the graph).
- CPU: two SHA-256 digests and one HMAC per round, well inside 10 ms.

Claude is told today to dry-run a large delete and show its summary first, so for those calls the preview replaces that step rather than adding to it.

## 7. Not in stage 1

Moves over a threshold, `delete_block`, URL-mode elicitation, and an MCP Apps view. Scheduled sessions keep today's behaviour because they do not declare elicitation.

Known limits:

- The Apply re-check compares the dry run's answer, not the graph: for `delete_page`, its title, counts and first three top-level blocks. An edit the preview doesn't show, such as to a block past those three, doesn't stop the delete.
- An approval is not single-use: within its 5 minutes, the same `requestState` and answer can be sent again with the same arguments, and each passes the re-check while the dry run still matches.

## 8. What must be checked live

- That claude.ai sends 2026-07-28 requests to this connector with `elicitation.form` declared, and shows the form (the spike saw the connector fall back to 2025-11-25 on `initialize`).
- Whether claude.ai shows its approval card and then the form, and whether that reads as one decision or two.
- Claude Code's terminal and Code tab form, and the roughly 90 s answer window.

## 9. Plan

Each stage test-first, one commit, `scripts/check.sh` at the end.

1. Gate and setting: `src/tools/write-preview.ts` (`PREVIEW_TOOLS`, `writePreviewMode`, `declaresFormElicitation`), settings key, tests that a 2026-07-28 call without the capability, a 2025-era call and `off` all behave as today.
2. Round 1 and round 2 through `registerGraphTools`: the form, signed state, accept writes, decline and cancel write nothing, a changed graph and a different call are refused, audit rows for each. Tests in `test/write-preview.test.ts` drive `mcpHandler` with raw 2026-07-28 requests, with and without `elicitation.form`.
3. Contract: `HINTS` for the four tools, `connector_help`, `tools-manifest.json`, README §11.8, the skill note.

## 10. Logseq skill note (for the PR body)

The owner's logseq-kb skill should say: on delete_page, delete_blocks, delete_tag and delete_property, a client that shows forms asks the person with the dry run and Apply / Cancel, so Claude need not dry-run those first itself there. "Not deleted: the preview was declined" (or cancelled) means the person said no: report it and don't retry. "The graph changed since the preview" means call again to see the new dry run. In scheduled sessions and on older clients nothing changes: keep dry-running large deletes and showing the summary first.
