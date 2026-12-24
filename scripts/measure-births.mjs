// Measures births of kept worlds (docs/protocols/kept-worlds.md): `node scripts/measure-births.mjs
// [births] [pack]` starts that many worlds (default 1000) of one pack (default wickerfold) in one
// disposable database, then expires twenty of them, and prints one JSON report.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startVitest } from "vitest/node";

const [births = "1000", pack = "wickerfold"] = process.argv.slice(2);
if (!/^[1-9]\d{0,4}$/u.test(births) || !/^[a-z-]+$/u.test(pack)) {
  process.stderr.write("Usage: node scripts/measure-births.mjs [births, up to 99999] [pack]\n");
  process.exit(2);
}
const root = fileURLToPath(new URL("../", import.meta.url));
const fake = path.join(root, "apps/runtime/test/cloudflare-native-fake.ts");
const vitest = await startVitest(
  "test",
  [],
  {
    config: false,
    root,
    watch: false,
    provide: { measured: { births: Number(births), pack } },
    include: ["scripts/measure-births.session.ts"],
    // Decision: 100 ms a birth, the 95th percentile of 1,000, and two minutes to open the database.
    testTimeout: 120_000 + Number(births) * 100,
    hookTimeout: 120_000,
  },
  {
    resolve: {
      alias: {
        "cloudflare:workers": fake,
        "cloudflare:workflows": fake,
        "agents/mcp/server": path.join(
          root,
          "apps/runtime/node_modules/agents/dist/mcp/server/index.js",
        ),
        agents: fake,
      },
    },
  },
);
await vitest.close();
