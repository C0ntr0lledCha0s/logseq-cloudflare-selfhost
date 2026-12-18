import { type Skill, type SkillSource, SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import settings from "../../../config/settings.json";
import { SKILL_ENTRIES, SKILL_FILES } from "./generated";

/**
 * Whether the connector serves its skill (SEP-2640), from config/settings.json's
 * connector.servesSkill. On unless set to false.
 */
export const SERVES_SKILL: boolean =
  (settings.connector as { servesSkill?: boolean }).servesSkill !== false;

/**
 * How long a client may keep the skill: an hour, shared by every caller, as the text holds nothing
 * about a user or graph. A deploy that changes the skill reaches clients within the hour.
 */
export const SKILL_CACHE_HINT = { ttlMs: 3_600_000, cacheScope: "public" } as const;

/**
 * Serves the entries built by connector/scripts/build-skill.mjs. The digests were computed at build
 * time, so a request hashes nothing: the SDK's catalog hashes every file per isolate, which cost more
 * than the Free plan's 10 ms of CPU on a cold start.
 */
const source: SkillSource = {
  async list() {
    return { skills: SKILL_ENTRIES };
  },
  async get(uri: string): Promise<Skill | undefined> {
    return SKILL_ENTRIES.find((entry) => entry.uri === uri);
  },
  async read(uri: string) {
    const text = SKILL_FILES[uri];
    return text === undefined ? undefined : { text, mimeType: "text/markdown" };
  },
};

/** One extension per isolate; it attaches to each request's server. */
export const servedSkill = new SkillsExtension({ source, cacheHint: SKILL_CACHE_HINT });
