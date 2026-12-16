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
  expect(report.world).toEqual({ id: "clockgrove.test-world", packVersion: "1.6.0" });
  expect([report.environment, report.clockgroveCommit]).toEqual([name, fixture.clockgroveCommit]);
  expect(report.queues.map(({ name, deadLetter }) => [name, deadLetter])).toEqual(
    ["reactions", "indexing", "effects"].map((queue) => [
      `${prefix}${queue}`,
      `${prefix}${queue}-dlq`,
    ]),
  );
  expect(report.recovery.backupsBucket).toBe(`${prefix}backups`);
  expect(report.database.hyperdrive).toBe(`${prefix}postgres`);
});

it("refuses a world environment that keeps no database history to restore from", async () => {
  await cp(path.join(root, "worlds/fixture/deploy"), path.join(scratch, "deploy"), {
    recursive: true,
  });
  const file = path.join(scratch, "deploy/environments/staging.json");
  const config = JSON.parse(await readFile(file, "utf8"));
  config.retention.databaseSeconds = 0;
  await writeFile(file, JSON.stringify(config));
  await writeFile(
    path.join(scratch, "manifest.json"),
    JSON.stringify({ id: fixture.id, version: "1.6.0" }),
  );
  await writeFile(path.join(scratch, "CLOCKGROVE_COMMIT"), `${fixture.clockgroveCommit}\n`);
  await expect(worldCloudCheck(await readWorld(scratch), "staging")).rejects.toThrow(
    "clockgrove.test-world staging: cloud check recovery: retention.databaseSeconds",
  );
});
