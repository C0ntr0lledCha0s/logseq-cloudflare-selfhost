import { existsSync, readFileSync } from "node:fs";

/**
 * Owner-specific words the served skill must not hold, kept out of the repo: the untracked, git-ignored
 * connector/.skill-private-terms and the SKILL_PRIVATE_TERMS environment variable (one per line or comma).
 * test/skill.test.ts refuses them alongside its generic checks; with neither present the list is empty.
 */
export function skillPrivateTerms() {
  const file = new URL("./.skill-private-terms", import.meta.url);
  const raw = [existsSync(file) ? readFileSync(file, "utf8") : "", process.env.SKILL_PRIVATE_TERMS ?? ""].join("\n");
  return raw
    .split(/[\n,]/)
    .map((term) => term.trim())
    .filter((term) => term && !term.startsWith("#"));
}
