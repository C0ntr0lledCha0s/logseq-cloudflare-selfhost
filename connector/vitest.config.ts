import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";
import { skillPrivateTerms } from "./vitest.skill-terms.mjs";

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
      // Tests run real D1 in workerd. Each push starts two CI runs of the same commit (push and
      // pull_request) on shared runners, and under that load a test that takes 2 s alone has taken
      // over vitest's default 5 s, a different test each time.
      testTimeout: 20_000,
      globalSetup: ["./vitest.global-setup.mjs"],
      setupFiles: ["./test/apply-migrations.ts"],
    },
  };
});
