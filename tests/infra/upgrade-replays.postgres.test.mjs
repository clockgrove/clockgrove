// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 25
// test-claim: db:verify replays each deployment order once per fixture and catches a clash in older rows
import { expect, it } from "vitest";
import {
  branch,
  checkout,
  environment,
  main,
  run,
  useRepository,
} from "./fixtures/upgrade-branches.mjs";

useRepository();

// Run the release check alone in the checkout, with its own Git base and PostgreSQL cluster.
async function releases(base, change) {
  const script = `
    import { applyMigrations, withDisposableDatabase } from "./scripts/database/lib.mjs";
    import { verifyReleases } from "./scripts/database/verify-releases.mjs";
    await withDisposableDatabase(async ({ tools, environment }) => {
      await applyMigrations(tools, environment);
      await verifyReleases(tools, environment);
    });
  `;
  return run(process.execPath, ["--input-type=module", "-e", script], {
    cwd: await checkout(change),
    env: { ...environment, CONTRACT_BASE_COMMIT: base },
  });
}

const file = "25_media_desk_tickets.sql";
const same = (text) => text;
const rename = (from, to) =>
  `UPDATE clockgrove.tenants SET display_name = '${to}' WHERE display_name = '${from}';\n`;

// Only main holds the original name. Every subsequent start shares the replacement fixture.
const changedFixture = () =>
  branch(
    main,
    0,
    "fixture",
    "../fixtures/current-schema.sql",
    (text) => text.replace("Representative tenant", "Replacement tenant"),
    "SELECT 1;\n",
  );

it.concurrent("counts direct and intermediate replays when two upgrades are overtaken", async () => {
  const first = await changedFixture();
  const next = (from, minute, slug) => branch(from, minute, slug, file, same, "SELECT 1;\n");
  const duplicate = await next(first, 1, "duplicate");
  const a = await next(duplicate, 3, "a");
  const b = await next(a, 4, "b");
  const { stdout: output } = await releases(b, await next(b, 2, "early"));
  const paths = (start, ...via) =>
    ["empty", "with rows"].flatMap((kind) =>
      [kind, ...via.map((state) => `${kind}, then from ${state.slice(0, 8)}`)].map((how) => [
        start.slice(0, 8),
        how,
      ]),
    );
  const actual = [
    ...output.matchAll(
      /upgraded a database deployed from (\w+): equals a fresh installation \((.+)\)/gu,
    ),
  ].flatMap(([, start, list]) => list.split("; ").map((how) => [start, how]));
  expect(actual.sort()).toEqual(
    [
      ...paths(main, a, b),
      ...paths(first),
      ...paths(duplicate, a),
      ...paths(a, b),
      ...paths(b),
    ].sort(),
  );
});

it.concurrent("refuses a change whose order matters only for the oldest fixture", async () => {
  const first = await changedFixture();
  const a = await branch(first, 2, "rename", file, same, rename("Representative tenant", "New"));
  const change = await branch(a, 1, "early", file, same, rename("New", "Current"));
  await expect(releases(a, change)).rejects.toMatchObject({
    stderr: expect.stringContaining(
      `upgrading a database deployed from ${main.slice(0, 8)}: its rows depend on whether it was also deployed from ${a.slice(0, 8)} (with rows)`,
    ),
  });
});
