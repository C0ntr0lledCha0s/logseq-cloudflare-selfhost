import { describe, expect, it } from "vitest";
import { skillEntry } from "@modelcontextprotocol/server/ext/skills";
import committedManifest from "../tools-manifest.json";
import { SKILL_ENTRIES, SKILL_FILES } from "../src/skill/generated";

const SKILL = "skill://logseq/logseq-connector/";
const TOOLS = new Set(committedManifest.map((tool) => tool.name));
/** snake_case words the skill quotes that are tool arguments, not tools. */
const ARGUMENTS = new Set(["convert_values"]);
const quoted = (text: string) => [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((match) => match[1]);

describe("the served skill's contract", () => {
  it("serves one skill whose entry matches what the SDK computes from the embedded text", async () => {
    expect(SKILL_ENTRIES.map((entry) => entry.uri)).toEqual([`${SKILL}SKILL.md`]);
    const files = Object.fromEntries(
      Object.entries(SKILL_FILES).map(([uri, text]) => [uri.slice(SKILL.length), text]),
    );
    expect(await skillEntry("logseq/logseq-connector", files)).toEqual(SKILL_ENTRIES[0]);
  });

  it("names only tools the connector has", () => {
    for (const [uri, text] of Object.entries(SKILL_FILES)) {
      const unknown = quoted(text).filter((name) => !TOOLS.has(name) && !ARGUMENTS.has(name));
      expect(unknown, uri).toEqual([]);
    }
  });

  it("lists every tool in the tool index, once", () => {
    const index = SKILL_FILES[`${SKILL}references/tools.md`];
    const rows = [...index.matchAll(/^\| `([a-z_]+)` \|/gm)].map((match) => match[1]);
    expect(rows.slice().sort()).toEqual([...TOOLS].sort());
    expect(new Set(rows).size).toBe(rows.length);
  });

  it("holds no personal or deployment details", () => {
    for (const [uri, text] of Object.entries(SKILL_FILES)) {
      expect(text, uri).not.toMatch(/c0ntr0l|\.cyou|bdo\b|\bjames\b|mcneil|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      for (const host of text.match(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)+\.(?:com|net|org|io|dev|nz|cyou)\b/gi) ?? []) {
        expect(host, uri).toMatch(/(^|\.)example\.com$/);
      }
    }
  });
});
