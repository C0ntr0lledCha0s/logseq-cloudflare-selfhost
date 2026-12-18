import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SKILLS_EXTENSION_ID, SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { skillEntry } from "@modelcontextprotocol/server/ext/skills";
import committedManifest from "../tools-manifest.json";
import settings from "../../config/settings.json";
import { mcpHandler } from "../src/mcp";
import { SKILL_ENTRIES, SKILL_FILES } from "../src/skill/generated";
import { SERVES_SKILL, SKILL_CACHE_HINT } from "../src/skill/serve";
import { SKILL_HELP } from "../src/tools/handwritten";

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
    for (const [uri, text] of Object.entries(SKILL_FILES)) expect(personalDetails(text), uri).toEqual([]);
  });

  it("flags a UUID, an email address, a host outside example.com and a private term", () => {
    expect(personalDetails("See https://mcp.example.com/mcp, sync.example.com and claude.ai; read SKILL.md on SDK 2.4.0.", [])).toEqual([]);
    expect(personalDetails("page 6f1c2e3a-0b4d-4c5e-8f9a-1b2c3d4e5f60", [])).toEqual(["6f1c2e3a-0b4d-4c5e-8f9a-1b2c3d4e5f60"]);
    expect(personalDetails("mail someone@acme.xyz", [])).toEqual(["someone@acme.xyz"]);
    expect(personalDetails("open https://mcp.someone.xyz/mcp", [])).toEqual(["mcp.someone.xyz"]);
    expect(personalDetails("open notes.someone.co.uk", [])).toEqual(["notes.someone.co.uk"]);
    expect(personalDetails("my graph is Secret-Garden", ["secret-garden"])).toEqual(["secret-garden"]);
  });
});

/** Hosts the skill may name besides example.com and its subdomains. */
const PUBLIC_HOSTS = new Set(["claude.ai"]);
/** Last labels that make a dotted word a file name, not a host. */
const FILE_EXTENSIONS = new Set(["md", "json", "jsonc", "ts", "mjs", "js", "html", "csv", "txt", "edn", "toml", "sh", "yml", "yaml", "png", "jpg", "pdf"]);
/**
 * Owner-specific words to refuse as well, from the untracked, git-ignored connector/.skill-private-terms
 * or the SKILL_PRIVATE_TERMS environment variable (one per line or comma). vitest.config.ts reads them and
 * binds them; with neither present the list is empty and only the generic checks run.
 */
const PRIVATE_TERMS = (env as unknown as { SKILL_PRIVATE_TERMS?: string[] }).SKILL_PRIVATE_TERMS ?? [];

/** What in `text` looks personal or deployment-specific: UUIDs, email addresses, hosts outside example.com, private terms. */
function personalDetails(text: string, privateTerms: string[] = PRIVATE_TERMS): string[] {
  const found = [...text.matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)].map((m) => m[0]);
  const emails = [...text.matchAll(/[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi)].map((m) => m[0]);
  found.push(...emails);
  const withoutEmails = emails.reduce((rest, email) => rest.replace(email, " "), text);
  for (const [host] of withoutEmails.matchAll(/\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+\b/gi)) {
    const last = host.slice(host.lastIndexOf(".") + 1).toLowerCase();
    if (FILE_EXTENSIONS.has(last) || /^\d+$/.test(last)) continue;
    if (/(^|\.)example\.com$/i.test(host) || PUBLIC_HOSTS.has(host.toLowerCase())) continue;
    found.push(host);
  }
  const lower = text.toLowerCase();
  for (const term of privateTerms) if (term && lower.includes(term.toLowerCase())) found.push(term);
  return found;
}

/** An SDK client connected to the real MCP handler, in this isolate, with the skill on or off. */
async function connect(servesSkill: boolean, era: "legacy" | "2026-07-28" = "legacy"): Promise<Client> {
  const e = env as Env;
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const ctx = createExecutionContext();
    const response = await mcpHandler(e, ctx, undefined, undefined, servesSkill)(new Request(input, init), e, ctx);
    await waitOnExecutionContext(ctx);
    return response;
  };
  const client = new Client(
    { name: "skill-test", version: "0.0.0" },
    era === "legacy" ? {} : { versionNegotiation: { mode: { pin: era } } },
  );
  await client.connect(new StreamableHTTPClientTransport(new URL("https://mcp.example.com/mcp"), { fetch }));
  return client;
}

describe("serving the skill", () => {
  it("is on by default, from config/settings.json", () => {
    expect(settings.connector.servesSkill).toBe(true);
    expect(SERVES_SKILL).toBe(true);
  });

  it("declares the extension, lists, gets and reads the skill, and every file matches its digest", async () => {
    const client = await connect(true);
    expect(client.getServerCapabilities()?.extensions?.[SKILLS_EXTENSION_ID]).toBeDefined();
    const skills = new SkillsClient(client);
    expect(skills.supported).toBe(true);

    const listing = await skills.list();
    expect(listing.invalid).toEqual([]);
    expect(listing.skills).toEqual(SKILL_ENTRIES);

    const uri = "skill://logseq/logseq-connector/SKILL.md";
    const got = await skills.get(uri);
    expect(got.skill).toEqual(SKILL_ENTRIES[0]);

    // read() checks each file's size and sha256 digest against the entry, and SKILL.md's frontmatter.
    const files = Object.keys(SKILL_FILES);
    expect(files).toHaveLength(3);
    for (const file of files) {
      const read = await skills.read(got.skill, file);
      expect(read.verified, file).toBe(true);
      expect(read.text, file).toBe(SKILL_FILES[file]);
    }
    const manifest = await skills.read(got.skill);
    expect(manifest.frontmatter).toMatchObject({ name: "logseq-connector" });

    // The plain resources/read a client without the skills helper would send.
    const read = await client.readResource({ uri });
    expect(read.contents).toEqual([{ uri, mimeType: "text/markdown", text: SKILL_FILES[uri] }]);
    await client.close();
  });

  it("gives an hour's public cache hint on the 2026-07-28 protocol", async () => {
    const client = await connect(true, "2026-07-28");
    const skills = new SkillsClient(client);
    const listing = await skills.list();
    expect(listing.skills).toEqual(SKILL_ENTRIES);
    expect({ ttlMs: listing.ttlMs, cacheScope: listing.cacheScope }).toEqual(SKILL_CACHE_HINT);
    const got = await skills.get(SKILL_ENTRIES[0].uri);
    expect({ ttlMs: got.ttlMs, cacheScope: got.cacheScope }).toEqual({ ttlMs: 3_600_000, cacheScope: "public" });
    expect((await skills.read(got.skill)).verified).toBe(true);
    await client.close();
  });

  it("serves nothing when the switch is off", async () => {
    const client = await connect(false);
    expect(client.getServerCapabilities()?.extensions?.[SKILLS_EXTENSION_ID]).toBeUndefined();
    const skills = new SkillsClient(client);
    expect(skills.supported).toBe(false);
    expect((await skills.list()).skills).toEqual([]);
    await expect(client.readResource({ uri: "skill://logseq/logseq-connector/SKILL.md" })).rejects.toThrow();
    // The tools are unchanged.
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    await client.close();
  });

  it("names the skill in connector_help only while it is served", async () => {
    const help = async (servesSkill: boolean) => {
      const client = await connect(servesSkill);
      const result = await client.callTool({ name: "connector_help", arguments: {} });
      await client.close();
      return (result.content as { type: string; text: string }[]).map((part) => part.text).join("");
    };
    expect(SKILL_HELP).toContain("skill://logseq/logseq-connector/SKILL.md");
    expect(await help(true)).toContain(SKILL_HELP);
    expect(await help(false)).not.toContain("logseq-connector");
  });
});
