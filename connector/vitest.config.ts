import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { existsSync, readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

/**
 * Owner-specific words the served skill must not hold, kept out of the repo: the untracked, git-ignored
 * connector/.skill-private-terms and the SKILL_PRIVATE_TERMS environment variable (one per line or comma).
 */
function skillPrivateTerms(): string[] {
  const file = new URL("./.skill-private-terms", import.meta.url);
  const raw = [existsSync(file) ? readFileSync(file, "utf8") : "", process.env.SKILL_PRIVATE_TERMS ?? ""].join("\n");
  return raw.split(/[\n,]/).map((term) => term.trim()).filter((term) => term && !term.startsWith("#"));
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.test.jsonc" },
        miniflare: {
          bindings: { TEST_MIGRATIONS: migrations, SKILL_PRIVATE_TERMS: skillPrivateTerms() },
          // Tests pass their own SYNC stub in the env; reaching this one is a test bug.
          serviceBindings: { SYNC: () => new Response("SYNC is not stubbed in this test", { status: 599 }) },
        },
      }),
    ],
    test: {
      include: ["test/**/*.test.ts"],
      globalSetup: ["./vitest.global-setup.mjs"],
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
