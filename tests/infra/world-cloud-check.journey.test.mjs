import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { root } from "../../scripts/ci/evidence.mjs";
import { worldCloudCheck } from "../../scripts/world/cloud-check.mjs";
import { readWorld } from "../../scripts/world/repository.mjs";

const fixture = await readWorld(path.join(root, "worlds/fixture"));
const scratch = await mkdtemp(path.join(os.tmpdir(), "clockgrove-cloud-check-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

it.each(["staging", "development"])("worlds/fixture %s passes the cloud check", async (name) => {
  const report = await worldCloudCheck(fixture, name);
  const prefix = `clockgrove-clockgrove-test-world--${name}--`;
  expect(report.world).toEqual({ id: "clockgrove.test-world", packVersion: "1.7.0" });
  expect([report.environment, report.clockgroveCommit]).toEqual([name, fixture.clockgroveCommit]);
  expect(report.queues.map(({ name, deadLetter }) => [name, deadLetter])).toEqual(
    ["reactions", "indexing", "effects"].map((queue) => [
      `${prefix}${queue}`,
      `${prefix}${queue}-dlq`,
    ]),
  );
  expect(report.recovery.backupsBucket).toBe(`${prefix}backups`);
  expect(report.database.hyperdrive).toBe(`${prefix}postgres`);
  expect(report.limits.requestLimit).toEqual({
    name: "REQUEST_LIMIT",
    namespace_id: { staging: "816285449", development: "924139710" }[name],
    simple: { limit: 60, period: 60 },
  });
  expect(report.privateGames).toEqual({ binding: "PRIVATE_GAME_DO" });
});

it("gives each fixture environment its own rate-limiting namespace", async () => {
  const [staging, development] = await Promise.all(
    ["staging", "development"].map((name) => worldCloudCheck(fixture, name)),
  );
  expect(staging.limits.requestLimit.namespace_id).not.toBe(
    development.limits.requestLimit.namespace_id,
  );
});

// A copy of the fixture world whose staging files `change` edits in place.
async function changedWorld(name, change) {
  const directory = path.join(scratch, name);
  await cp(path.join(root, "worlds/fixture/deploy"), path.join(directory, "deploy"), {
    recursive: true,
  });
  const files = ["environments", "wrangler"].map((kind) =>
    path.join(directory, `deploy/${kind}/staging.json`),
  );
  const [config, wrangler] = await Promise.all(
    files.map(async (file) => JSON.parse(await readFile(file, "utf8"))),
  );
  change({ config, wrangler });
  await writeFile(files[0], JSON.stringify(config));
  await writeFile(files[1], JSON.stringify(wrangler));
  await writeFile(
    path.join(directory, "manifest.json"),
    JSON.stringify({ id: fixture.id, version: "1.7.0" }),
  );
  await writeFile(path.join(directory, "CLOCKGROVE_COMMIT"), `${fixture.clockgroveCommit}\n`);
  return readWorld(directory);
}

const unbound = ({ wrangler }) => {
  wrangler.durable_objects.bindings = wrangler.durable_objects.bindings.filter(
    ({ name }) => name !== "PRIVATE_GAME_DO",
  );
};

it("passes a world environment that binds no private games, and reports none served", async () => {
  const world = await changedWorld("unbound", (files) => {
    unbound(files);
    files.wrangler.migrations.pop();
  });
  expect((await worldCloudCheck(world, "staging")).privateGames).toEqual({ binding: null });
});

it.each([
  ["missing", ({ wrangler }) => wrangler.migrations.pop()],
  ["misplaced", ({ wrangler }) => wrangler.migrations.unshift(wrangler.migrations.pop())],
  [
    "left without its binding",
    (files) => {
      unbound(files);
    },
  ],
])("refuses a private-game Durable Object migration %s", async (name, change) => {
  await expect(worldCloudCheck(await changedWorld(name, change), "staging")).rejects.toThrow(
    "Durable Object migrations",
  );
});

it("refuses a world environment that keeps no database history to restore from", async () => {
  const world = await changedWorld("history", ({ config }) => {
    config.retention.databaseSeconds = 0;
  });
  await expect(worldCloudCheck(world, "staging")).rejects.toThrow(
    "clockgrove.test-world staging: cloud check recovery: retention.databaseSeconds",
  );
});
