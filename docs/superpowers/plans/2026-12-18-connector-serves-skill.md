# The connector serves its own skill: plan

Spec: `docs/superpowers/specs/2026-12-18-connector-serves-skill-design.md`. One commit per stage; `scripts/check.sh` after each.

1. **Build step.** `connector/scripts/build-skill.mjs` (with `build-skill.test.mjs`): collect `connector/skill/<name>/**/*.md`, build each entry with the SDK's `skillEntry`, render `connector/src/skill/generated.ts`, `--write` or check. Wire into `scripts/check.sh` (and its test). Test first: render is deterministic, a missing `SKILL.md` or a name that doesn't match its folder is refused, a stale module is reported.
2. **Skill content.** `connector/skill/logseq-connector/SKILL.md` plus references, from the general sections of the LC-59 split and the current `connector_help`. Contract test (vitest): every tool the skill names is in `tools-manifest.json`, every manifest tool is in the skill's tool index, no personal content markers, and the generated entries equal what `skillEntry` computes from the embedded text.
3. **Serve it.** A `SkillSource` over the generated module, attached in `connector/src/mcp.ts` with the cache hint, behind `connector.servesSkill`. Tests through the real handler with an SDK-shaped JSON-RPC client: capability declared, `skills/list`, `skills/get`, `resources/read` with digests that match; switch off removes the capability and the methods.
4. **Docs.** README §11.8, `connector_help` and the server instructions name the skill; the Logseq skill note for the PR body.
