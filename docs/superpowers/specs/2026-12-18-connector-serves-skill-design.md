# The connector serves its own skill: design

Date: 2026-12-18
Issue: LC-6 ("Ship an agent skill with the connector"). Areas: connector, contract, docs.
Branch: `feat/connector-serves-skill`, from `origin/main` at `c3a3fb7`. No patch, route or D1 change.
Builds on: `docs/spikes/2026-12-18-mcp-extensions-for-the-connector.md` (LC-142: build, hash at build time), SEP-2640 (the MCP Skills extension, `io.modelcontextprotocol/skills`, Final) and the LC-59 split of the owner's logseq-kb skill (about 60% of it is general connector guidance).

## 1. Goal

Clients that support Skills over MCP (Claude Code, claude.ai where the organisation has it on) load a "how to use this connector" skill from the connector itself, on demand. The skill ships with each deploy, so it can't drift from the tools the way a separately installed skill does. Clients without the extension lose nothing: `connector_help` and the server instructions are unchanged in what they say.

Acceptance:

1. `skills/list`, `skills/get` and `resources/read` on the real handler return one skill, `logseq-connector`, whose digests match its files.
2. The server declares the `io.modelcontextprotocol/skills` extension and `resources`. With `connector.servesSkill: false` in `config/settings.json` it declares neither and answers `skills/list` with method not found.
3. Nothing is hashed per request: digests and sizes are worked out at build time and committed as a generated module, which `scripts/check.sh` checks is current.
4. A contract test fails when the skill names a tool the connector doesn't have, or when the connector has a tool the skill doesn't name.
5. The skill holds no personal content: no owner, graph or client names, no page UUIDs; examples use `mcp.example.com` and `sync.example.com`.

## 2. Decisions

- **SDK version (call).** The docs name `@modelcontextprotocol/server` 2.5.0, and 2.6.0 is on npm. `agents` (0.32.0 here, 0.37.1 latest) pins `@modelcontextprotocol/server` exactly at 2.4.0 as a peer, and the connector's handler is `agents/mcp/server`'s `createMcpHandler`. Bumping the server SDK alone would break that peer pin and run the handler against an SDK it wasn't built for. So this stays on 2.4.0, which LC-142 showed serving the extension correctly to an SDK client. Revisit when `agents` moves its pin.
- **Static source, not a catalog.** `SkillsExtension.load(memorySkillFiles(...))` hashes every file when the isolate starts (10.9 ms CPU cold in LC-142, over the Free plan's 10 ms). A `SkillSource` over precomputed entries reads only what it is asked for. The entries come from the SDK's own `skillEntry` at build time, so they pass the SDK's checks (name matches path, sizes, digests).
- **Generated module, checked like the manifest.** `node connector/scripts/build-skill.mjs --write` writes `connector/src/skill/generated.ts`; without `--write` it exits 1 when the committed module is stale. `scripts/check.sh` runs it next to the tools-manifest check, plus the script's own `node --test` file.
- **URI.** `skill://logseq/logseq-connector/SKILL.md` (prefix `logseq`, name `logseq-connector`), with references under `skill://logseq/logseq-connector/references/`.
- **Cache hint.** `ttlMs` one hour, `cacheScope` `public`: the content is the same for every caller and changes only on deploy.
- **Switch.** `connector.servesSkill` in `config/settings.json`, default true when absent. It is read from the bundled settings, as `timeZone` is.
- **Every tool named (call).** The contract test makes adding, removing or renaming a tool fail until the skill's tool index is updated. That is the drift LC-6 exists to stop, and the cost is one table row per tool.

## 3. Cost on the Free plan

Each `skills/list`, `skills/get` and `resources/read` is one Worker request and passes the OAuth check like any MCP request (no D1 read; the provider's token read is in KV). A host that loads the skill makes about 1 list plus 1 read of `SKILL.md`, and reads a reference only when the skill points it there. With `ttlMs` an hour, a host re-lists at most hourly. CPU per request is a map lookup and a JSON response (LC-142 measured 1-3 ms warm in Node for a `resources/read` from a static source). No D1, KV writes, Vectorize or Workers AI.

## 4. Out of scope

- Trimming the owner's own logseq-kb plugin to the personal parts (LC-59), after this deploys.
- Routine sessions (LC-144) don't load server skills; they keep using the owner's skill.
- MCP Apps and elicitation (LC-42).
