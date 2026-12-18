# Spike: skills over MCP, MCP Apps and elicitation for the connector (LC-142)

Date: 2026-12-18. Issue: LC-142. Builds on LC-6 (serve the connector's skill from the server) and LC-42 (preview a write before it applies). Related: LC-144 (trigger-based agent runs), which runs in scheduled-task sessions.

Evidence is marked **verified** (run or read on this date) or **inferred** (from docs or reasoning, not run). The prototypes and their raw results are in the spike's scratch folder (`prototype/`, `notes/`). Nothing was deployed, and nothing was written to the graph. The live probes sent only `initialize`, `server/discover`, `tools/list` and `skills/list`.

## Questions

1. Do claude.ai custom connectors fetch skills a server publishes, and what does Claude Code need?
2. Does the connector's stack (agents 0.32.0 `createMcpHandler` over `@modelcontextprotocol/server` 2.4.0) negotiate protocol 2026-07-28, and can it declare `capabilities.extensions`?
3. MCP Apps: does claude.ai render `ui://` views for custom connectors, does ext-apps fit a Worker, and what does it cost per request?
4. Elicitation: is it available to custom connectors, can a tool ask mid-call through the stateless handler, and could it replace LC-42's write preview? How does it sit with claude.ai's approval card for destructive tools?
5. Which plan and organisation settings does the owner need to check?

## Short answer

- **LC-6 (skills over MCP): build.** The live connector already answers `server/discover` with 2026-07-28. The installed SDK has `SkillsExtension`, and under agents' `createMcpHandler` it serves `skills/list`, `skills/get` and `resources/read` and declares the extension (verified locally). claude.ai chats and Claude Code both load skills from custom connectors, on the plans and settings in question 5. Serve one generic skill (the connector's writing rules), with digests computed at build time. Keep the owner's personal skill separate, and keep it for scheduled-task sessions, which do not load server skills.
- **LC-42 (write preview): build stage 1 with elicitation, not a widget.** A tool can return `input_required` with a form, and the client re-calls it with the answer. This works statelessly through the connector's handler (verified locally, accept and decline). The form shows in claude.ai chats, the Code tab and claude.ai/code sessions. The tool must check the caller declared elicitation, because otherwise the SDK refuses the call (-32021), and fall back to today's dry-run text. Bind the answer to a fingerprint of the dry-run so a changed graph is refused, not applied.
- **MCP Apps (widgets): revisit.** They render for custom connectors in claude.ai, and the server side needs no new package. But a view's `callServerTool` skips claude.ai's approval prompt, which is the opposite of what a write preview is for, organisation access to app tools varies, and Claude Code shows nothing. Revisit for read views (task list, outline, graph health), not for confirming writes.

## Findings

### 1. Skills over MCP (SEP-2640, `io.modelcontextprotocol/skills`)

**Client side (inferred, from claude.com/docs/connectors/building/skills and code.claude.com/docs/en/mcp, read this date):**

- Claude Code v2.1.331 and later loads server skills. That includes claude.ai/code cloud sessions. The docs exclude scheduled tasks (routines), Slack, `--cloud`, `-p`, GitHub Actions and the Agent SDK. **LC-144's routine-fired sessions will not see a server skill**, so they must keep loading the owner's skill another way.
- Claude chats (web, desktop, mobile) load them on Pro, Max, Ultra, Team and Enterprise, custom connectors included. They do not load them outside the unified Chat and Cowork experience, with most "Auto" or unsupported models, or in HIPAA organisations.
- On Team and Enterprise, an Owner must turn on "Skills over MCP" and "Plugins and skills". The docs say this becomes the default on 2027-01-21.
- Enterprise organisations with scanning on scan custom connectors' skills.
- New skills can take up to a day to appear, and a changed list can take hours.
- Limits: 100 skills and 512 KiB per server; 512 files and 16 MiB per skill. The frontmatter keys `allowed-tools`, `hooks` and `model` are ignored.
- The server must speak 2026-07-28 over Streamable HTTP (via `server/discover`) and keep `initialize`. It must declare `capabilities.resources` and the extension, and its results must carry `ttlMs` and `cacheScope`. The docs name `@modelcontextprotocol/server` 2.5.0 in their guide.

**Server side (verified):**

- `connector/src/mcp.ts` imports `createMcpHandler` from `agents/mcp/server`. In agents 0.32.0 that is `createStatelessMcpHandler` (`handler-stateless-*.js:280-359`). It calls the SDK's `createMcpHandler(factory, {legacy: "reject"})` for 2026-07-28 traffic and its own compatibility handler for 2025-era `initialize` traffic. The SDK's `Server` registers `server/discover` when it supports a modern version (`mcp-*.mjs:788-872`).
- A scratch copy of the connector's wiring (`prototype/server.mjs`, run by `run-local.mjs`), with `SkillsExtension.load(...)` attached, gave these results:
  - `initialize` asking 2025-11-25 or 2025-06-18 returned that version. Asking 2026-07-28 returned 2025-11-25, which is how the spec says to fall back.
  - Every answer declared `resources` and `extensions: {"io.modelcontextprotocol/skills": {"directoryRead": true}}`, so **`capabilities.extensions` can be declared** on both eras.
  - `server/discover` returned `supportedVersions: ["2026-07-28"]` with the extension.
  - `skills/list` and `skills/get` returned entries with sha256 digests and the configured `ttlMs: 3600000` and `cacheScope: "public"`. `resources/read` of `skill://logseq/logseq-connector/SKILL.md` returned `text/markdown`.
- Live connector, read-only (`run-live.mjs`):
  - `initialize` asking 2025-11-25 → 2025-11-25. Asking 2026-07-28 → 2025-11-25. Capabilities were `tools` only.
  - Modern `server/discover` → 200, `supportedVersions: ["2026-07-28"]`, with the server instructions. **The deployed connector already serves 2026-07-28.**
  - Modern `tools/list` → 200, 62 tools, `ttlMs: 0`, `cacheScope: "private"`.
  - Modern `skills/list` → -32601 Method not found. That is expected, since nothing is attached yet.
- SDK version: 2.4.0, the version in the repo, has `SkillsExtension`, `SkillSource` and `skillEntry`, and served them in the test above. The docs name 2.5.0, and 2.6.0 is current. Nothing tested shows that 2.4.0 falls short, but nothing tested shows what changed in 2.5.0 either (see Risks).
- The real skill (4 files, 74,504 bytes) loaded with `SkillsExtension.load` in 10.87 ms CPU on first load and 1.26 ms (median) warm, in Node (`run-size.mjs`).
- **Build step** (`build-skills.mjs`): `skillEntry("logseq/logseq-connector", files)` precomputes entries and digests at build time into `skills.generated.json` (78,420 bytes). A `SkillSource` (`list`, `get`, `read`) serves it through `new SkillsExtension({source, cacheHint})` with no hashing at request time (`run-static.mjs`). Warm `resources/read` took 1.82 ms CPU median and 3.1 ms p95.
- The Worker needs `WeakRef` (compatibility date 2025-05-05 or later). The repo's date is 2026-07-11, so that is met.

### 2. Protocol 2026-07-28 through `createMcpHandler`

Covered above, three ways:

- (a) the SDK and agents code was read;
- (b) the scratch server served both eras;
- (c) the live connector answered `server/discover` on 2026-07-28 and fell back to 2025-11-25 on `initialize`.

The extension declaration appears in both `initialize` and `server/discover` once attached. The modern requests need `MCP-Protocol-Version`, `Mcp-Method` and, for methods with a `name` or `uri`, `Mcp-Name` headers. The SDK refuses requests without them (-32020, seen while building the probe). Clients handle this; it matters only for our own tests.

### 3. MCP Apps (ext-apps)

- **Rendering (inferred, from the docs and support article):** views from custom connectors added by URL render in claude.ai web and desktop. The support article says Cowork and mobile too. Claude Code is text only. The side panel, app tools, entry points and embedded sites are not available in every organisation, and Team and Enterprise Owners can turn off interactive tool calls. There is no protocol revision requirement.
- **Approval (inferred, quoted from the docs):** "When your view calls your own server's tools with app.callServerTool, the user doesn't see the prompt." An Apply button in a preview view would therefore write without claude.ai's approval card.
- **Server side (verified by reading the package):** a tool sets `_meta.ui.resourceUri` to a `ui://` resource whose MIME type is `text/html;profile=mcp-app`. External origins are listed in `_meta.ui.csp.resourceDomains`. The view is served from `<sha256(server URL), first 32 hex>.claudemcpcontent.com`. `@modelcontextprotocol/ext-apps` 2.2.0's server helper is 561 bytes and imports no Node APIs. Its peer dependencies are server, core and client ^2 and zod ^4.2, which the connector already meets. The server side is `_meta` plus an HTML string, so a Worker can serve it without the package.
- **View bundle (verified, measured):** `app.js` 41,654 bytes (11,903 gzip), `app-bridge.js` 39,975 (10,546 gzip), `app-with-deps.js` 264,627 (70,591 gzip). It can be inlined in the resource or served from the connector's origin and listed in the CSP. Inlining adds about 42–265 KB to the Worker bundle.
- **Not built:** a live view. It needs the claude.ai UI to check, and the decision below does not depend on it.

### 4. Elicitation

- **Client side (inferred, from the docs):**
  - Where it shows: claude.ai chats on web, desktop and mobile, on 2026-07-28, when the call declares elicitation. Also Claude Code's terminal and Code tab, VS Code 2.1.346 or later, and claude.ai/code sessions for the owner.
  - Where it does not: separate Cowork, `-p`, or scheduled and unattended runs. On earlier protocol revisions, Claude Code declares a bare `elicitation {}` for claude.ai connectors.
  - Limits: plan for about 90 s to answer; at most 9 rounds per call, 4 requests per result and 10 per call; results under 32 KiB; at most 64 fields; the message is at most 4,000 characters, shown as one plain-text paragraph. Ask for secrets with a link, never a form.
  - The server must read the client's capabilities from each request's `_meta`. There is no session to remember them in.
- **Server side (verified, `run-elicit.mjs`).** A `delete_page_demo` tool works like this:
  - It reads `inputResponse(ctx.mcpReq.inputResponses, "confirm")`.
  - With no answer yet, it returns `inputRequired({inputRequests: {confirm: inputRequired.elicit({message, requestedSchema: {apply: boolean}})}, requestState})`.
  - Results through agents' `createMcpHandler`:
    - Round 1 → 200, `resultType: "input_required"`, a form-mode `elicitation/create`.
    - Retry with accept → applied, `resultType: "complete"`.
    - Retry with decline → "Not deleted: the person answered decline."
    - Without the elicitation capability → 400, -32021 "the request's client capabilities do not declare the required capability".
  - `ctx.mcpReq.elicitInput`, the 2025-era call, throws on 2026-07-28 requests and is deprecated. Only the multi round-trip form works here.
- **Replacing LC-42's preview.** The dry-run summary (page, block count, linked pages, a snippet) fits in a 4,000-character plain paragraph. The person sees a form with the message and an "Apply this delete" checkbox. A decline or a timeout answers as text, and nothing is written.
- **With the destructive approval card (not verified).** claude.ai asks for approval before it calls a destructive tool. Elicitation happens inside the call, so the likely result is two prompts: the card, then the form. That needs a UI check. If it holds, use the form only where it adds facts the card cannot show (the dry-run), not as a second yes.

### 5. Plan and organisation (owner to check)

Not guessed. The owner should check:

- the plan (Pro, Max, Ultra, Team or Enterprise);
- whether the unified Chat and Cowork experience is on;
- on Team or Enterprise, whether an Owner has turned on **Skills over MCP** and **Plugins and skills** (or wait for the 2027-01-21 default);
- whether app tools and interactive tool calls are allowed;
- whether the organisation has HIPAA or other compliance settings that switch these off;
- whether skill scanning is on.

The Claude Code check: `/mcp` shows a Protocol row for the connector. "No Protocol row" means the server lacks 2026-07-28.

## Cost

All figures are inferred unless they say measured. The Free plan gives 100k Worker requests a day and 10 ms CPU per request.

- **Skills.** Each load costs one `skills/list`, one `skills/get` and one `resources/read` per file read. That is about 2–6 requests when a host loads the skill. With `ttlMs: 3600000` the host may reuse them for an hour, so a busy day costs tens of requests, not thousands. A longer `ttlMs` cuts requests but delays edits; the docs already say a changed list can take hours. Use `cacheScope: "private"` if the skill text ever holds anything specific to the owner. With build-time digests, warm CPU was measured at 1–3 ms per request in Node. No D1, KV or AI use.
- **Cold start.** The first request in a fresh Node process took about 42–64 ms CPU, with or without skills attached (measured, `cold-results.txt`). That is the handler's own warm-up, not the extension, and it is Node, not workerd. The deployed Worker already pays whatever that costs in workerd. Measure there before claiming any number.
- **Runtime hashing.** `SkillsExtension.load` hashed the 74 KB skill in 10.87 ms CPU on a cold load (measured, Node). That is over the Free plan's 10 ms, which is why digests belong at build time.
- **Elicitation.** One extra request per confirmed write: the round 1 answer and the retry. The dry-run runs twice (round 1 and the apply check), which doubles its D1 or Durable Object reads for that call. That is small for single deletes, but count it for batch writes.
- **MCP Apps.** One `resources/read` per view per host cache, plus one request per `callServerTool`. A 265 KB inlined bundle adds to every Worker cold start's script parse.

## Risks

- **SDK version.** The docs name `@modelcontextprotocol/server` 2.5.0, and the repo has 2.4.0. 2.4.0 served the extension correctly to a hand-written client, but claude.ai's client may rely on something 2.5.0 added. Bump to the current 2.x in the build, and run the connector suite.
- **Two skills that overlap.** The owner already loads a personal Logseq skill. A server skill with overlapping rules could contradict it, or load twice. Keep the server skill to the connector's own rules (what `connector_help` says) and leave the owner's conventions in their skill. Never put the graph name or page UUIDs in the committed skill.
- **Scheduled sessions miss it.** Routine-fired sessions (LC-144) do not load server skills and cannot answer elicitation. Those tools must keep working without either.
- **`requestState` is client-held.** A client can send back any `requestState`. The retry must recompute the dry-run from the tool's arguments and refuse when its fingerprint differs from the one in a signed `requestState` (the SDK has a `requestState.verify` hook), never apply what the state says.
- **Capability drift.** A client that stops declaring elicitation gets the fallback. Without the check it gets a 400, which reads as a broken tool.
- **Double prompts.** Not verified (finding 4).
- **workerd CPU.** All CPU numbers are from Node.

## What would change the answer

- A UI check shows claude.ai does not load skills from this connector after a day, with the settings on: then LC-6 becomes revisit until it does.
- The approval card and the form both appear on every destructive call and people find it tiresome: then keep elicitation only for batch writes and large deletes.
- claude.ai adds an approval prompt to `callServerTool`, or the organisation turns app tools on and a read view is wanted: then widgets move up.
- workerd's first request on the Free plan exceeds 10 ms CPU once the extension is attached: then move the skill into a static asset or trim it.

## Proposed next steps

**LC-6 (feature lane):**

1. Bump `@modelcontextprotocol/server` to the current 2.x and run the gate.
2. Add `connector/skills/logseq-connector/` with a generic `SKILL.md` built from `connector_help`, plus a build script that writes the digests (as in `build-skills.mjs`).
3. Attach `new SkillsExtension({source, cacheHint: {ttlMs: 3600000, cacheScope: "private"}})` in `mcp.ts`. Add a vitest that runs `skills/list`, `skills/get` and `resources/read` through the real handler, and one that `initialize` declares the extension.
4. After deploy: check `/mcp` in Claude Code shows the Protocol row and the skill. Check claude.ai a day later.
5. Docs: README §11.8, `connector_help` (one line pointing at the skill), and the Logseq skill note.

**LC-42 stage 1 (feature lane):**

1. Add a confirm step to `delete_page`, `delete_blocks` and batch moves over a threshold. Ask only when the caller declares elicitation; otherwise keep today's dry-run text.
2. Sign `requestState` with a dry-run fingerprint, and refuse on mismatch, naming the entry.
3. Tests: accept, decline, timeout or cancel, no capability, and a changed graph between rounds.
4. A UI check of the approval card and the form together, recorded in the spec.

**Widgets:** revisit after LC-6 and LC-42 land, starting with a read-only task list view.
