import "./feature-lists.mjs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { writeSourceLists } from "./source-lists.mjs";

writeSourceLists();

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// `pnpm run measure:act`: acts timed alone, so no other file shares the CPU or PostgreSQL with them.
export default defineConfig({
  resolve: {
    alias: {
      "cloudflare:workers": at("../apps/runtime/test/cloudflare-native-fake.ts"),
      "cloudflare:workflows": at("../apps/runtime/test/cloudflare-native-fake.ts"),
      // The Agents SDK needs the Workers runtime; the measurement never runs its owner.
      agents: at("../apps/runtime/test/cloudflare-native-fake.ts"),
    },
  },
  test: {
    // Decision: about ten times what the measurement takes on a 24-thread desktop.
    testTimeout: 600_000,
    globalSetup: [at("../packages/testkit/src/postgres.mjs")],
    environment: "node",
    include: ["scripts/measure-act.session.ts"],
    reporters: ["dot"],
  },
});
