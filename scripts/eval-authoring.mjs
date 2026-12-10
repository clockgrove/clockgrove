import { spawnSync } from "node:child_process";

// The native harness owns PostgreSQL and workerd lifecycle, exactly as test:authoring does.
const result = spawnSync(
  "pnpm",
  [
    "test:runtime",
    "apps/runtime/test/authoring-eval.journey.postgres.test.ts",
    "apps/runtime/test/authoring-compiler.journey.postgres.test.ts",
  ],
  { stdio: "inherit", env: process.env },
);
if (result.error) throw result.error;
process.exit(result.status ?? 1);
