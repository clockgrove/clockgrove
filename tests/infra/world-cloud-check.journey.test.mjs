import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { checkInfrastructure } from "../../infra/check-configuration.mjs";
import { root } from "../../scripts/ci/evidence.mjs";
import { worldCloudCheck } from "../../scripts/world/cloud-check.mjs";
import { readWorld } from "../../scripts/world/repository.mjs";

const fixture = await readWorld(path.join(root, "worlds/fixture"));
const scratch = await mkdtemp(path.join(os.tmpdir(), "clockgrove-cloud-check-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

it.each(["staging", "development"])("worlds/fixture %s passes the cloud check", async (name) => {
  const report = await worldCloudCheck(fixture, name);
  const prefix = `clockgrove-clockgrove-test-world--${name}--`;
  expect(report.world).toEqual({ id: "clockgrove.test-world", packVersion: fixture.packVersion });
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
    JSON.stringify({ id: fixture.id, version: fixture.packVersion }),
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

it("names every missing binding and migration for a guest pack in configuration and deploy --plan", async () => {
  const { directory } = await changedWorld("guests", (files) => {
    unbound(files);
    const { wrangler } = files;
    wrangler.durable_objects.bindings.shift();
    wrangler.workflows.shift();
    wrangler.r2_buckets = wrangler.r2_buckets.filter(({ binding }) => binding !== "ASSETS_BUCKET");
    wrangler.migrations[0].new_sqlite_classes.shift();
    wrangler.migrations.pop();
    wrangler.triggers.crons.shift();
    wrangler.queues.consumers.pop();
  });
  for (const file of ["manifest.json", "resources"])
    await cp(path.join(fixture.directory, file), path.join(directory, file), { recursive: true });
  const development = path.join(directory, "deploy/wrangler/development.json");
  const wrangler = JSON.parse(await readFile(development, "utf8"));
  unbound({ wrangler });
  wrangler.migrations.pop();
  delete wrangler.triggers;
  await writeFile(development, JSON.stringify(wrangler));

  const staging =
    'deploy/wrangler/staging.json: missing binding WORLD_DO (WorldDO), binding PRIVATE_GAME_DO (PrivateGameDO), binding WORLD_PROVISIONING_WORKFLOW (WorldProvisioningWorkflow), binding ASSETS_BUCKET, Durable Object migrations v1 new_sqlite_classes [WorldDO], Durable Object migrations v3 new_sqlite_classes [PrivateGameDO], cron trigger "*/5 * * * *", queue consumer clockgrove-clockgrove-test-world--staging--effects';
  const failure = await checkInfrastructure(root, directory).catch((error) => error);
  expect(failure.message).toContain(
    'deploy/wrangler/development.json: missing binding PRIVATE_GAME_DO (PrivateGameDO), Durable Object migrations v2 new_sqlite_classes [PrivateGameDO], cron trigger "*/5 * * * *", cron trigger "2,7,12,17,22,27,32,37,42,47,52,57 * * * *"',
  );
  expect(failure.message).toContain(staging);
  const plan = spawnSync(
    process.execPath,
    ["scripts/world-deploy.mjs", "--world", directory, "--environment", "staging", "--plan"],
    { cwd: root, encoding: "utf8" },
  );
  expect(plan.stderr.trim()).toBe(`world:deploy: ${path.relative(root, directory)}/${staging}`);
  expect(plan.status).toBe(1);
  expect(plan.stdout).toBe("");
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
