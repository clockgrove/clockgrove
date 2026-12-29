// test-tier: 0
// test-seconds: 25
// test-claim: db:verify replays each deployment order once per fixture and catches a clash in older rows
import { expect, it } from "vitest";
import { branch, main, merge, useRepository, verify } from "./fixtures/upgrade-branches.mjs";

useRepository();

const file = "25_media_desk_tickets.sql";
const same = (text) => text;
const rename = (from, to) =>
  `UPDATE clockgrove.tenants SET display_name = '${to}' WHERE display_name = '${from}';\n`;

// Only main holds the original name. Every subsequent start shares the replacement fixture.
const changedFixture = async () =>
  merge(
    main,
    await branch(
      main,
      0,
      "fixture",
      "../fixtures/current-schema.sql",
      (text) => text.replace("Representative tenant", "Replacement tenant"),
      "SELECT 1;\n",
    ),
  );

it.concurrent("counts direct and intermediate replays when two upgrades are overtaken", async () => {
  const first = await changedFixture();
  const next = async (from, minute, slug) =>
    merge(from, await branch(from, minute, slug, file, same, "SELECT 1;\n"));
  const duplicate = await next(first, 1, "duplicate");
  const a = await next(duplicate, 3, "a");
  const b = await next(a, 4, "b");
  const change = await branch(duplicate, 2, "early", file, same, "SELECT 1;\n");
  const { passed, output } = await verify(b, await merge(b, change));
  expect(passed, output).toBe(true);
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
  const a = await merge(
    first,
    await branch(first, 2, "rename", file, same, rename("Representative tenant", "New")),
  );
  const change = await branch(first, 1, "early", file, same, rename("New", "Current"));
  const { passed, output } = await verify(a, await merge(a, change));
  expect(passed).toBe(false);
  expect(output).toContain(
    `upgrading a database deployed from ${main.slice(0, 8)}: its rows depend on whether it was also deployed from ${a.slice(0, 8)} (with rows)`,
  );
});
