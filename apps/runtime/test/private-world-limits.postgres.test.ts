// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 15
// test-claim: Private worlds spend within the budgets of the town they were started from, together, and stop spending when it is paused; of a town's mode and its own a private world has both, so neither weakens the other.
import { afterAll, beforeAll, expect, it } from "vitest";
import { openTown, packBirth, start, TOWN } from "./kept-world-fixture.js";
import { holdCluster, testWorld, truthOf, withClient } from "./world-fixture.js";

let cluster: Awaited<ReturnType<typeof holdCluster>>;
beforeAll(async () => {
  cluster = await holdCluster((opened) => openTown(opened, 5));
}, 60_000);
afterAll(() => cluster?.close());

it("shares one budget and one pause among a town and the worlds started from it", async () => {
  const truth = truthOf(cluster.fixture);
  const pack = packBirth(await testWorld());
  const [town, first, second, other] = await withClient(
    cluster.fixture.environment,
    async (client) => {
      const born = [];
      for (const caseId of ["town", "first", "second", "other"])
        born.push(await start(client, pack, caseId));
      return born as [(typeof born)[0], (typeof born)[0], (typeof born)[0], (typeof born)[0]];
    },
  );
  const space = await truth(
    `DELETE FROM clockgrove_birth.kept_worlds WHERE world_id = '${town.worldId}';
     UPDATE clockgrove_birth.kept_worlds SET town_world_id = '${town.worldId}'
      WHERE world_id IN ('${first.worldId}', '${second.worldId}');
     SELECT min(space_id) FROM clockgrove.timeline_partitions WHERE world_id = '${town.worldId}'`,
  ).then((rows) => rows.trim().split("\n").at(-1)!);
  const townPlace = `'${TOWN}', '${town.worldId}', '${town.timelineId}', '${space}'`;
  /** What `world`'s own principal is told when it asks for, or settles, the model call `call`. */
  const spend = async (world: typeof town, call: string, settle = false) => {
    const place = `'${TOWN}', '${world.worldId}', '${world.timelineId}', '${space}', 'private_referee', '${call}'`;
    const rows = await truth(
      `SET app.tenant_id = '${TOWN}'; SET app.principal_id = 'system:world:${world.worldId}';
       SET app.privacy_ceiling = '{"version":1,"allowedCategories":["public_scene"]}';
       SELECT ${settle ? `clockgrove.settle_space_usage(${place}, 1, 10, 10)` : `concat_ws(' ', a.decision, a.cause) FROM clockgrove.admit_space_usage(${place}) a`}`,
    );
    return rows.trim().split("\n").at(-1);
  };
  await truth(
    `INSERT INTO clockgrove.usage_budgets (tenant_id, world_id, timeline_id, space_id, scope,
       category, quantity, period, max_quantity, principal_id)
     VALUES (${townPlace}, 'world', 'model_call', 'calls', 'day', 1, 'host')`,
  );
  expect(await spend(first, "a")).toBe("admitted");
  // A call another of its worlds has in hand, and one it has made, count alike.
  expect(await spend(second, "b")).toBe("refused usage_budget_exhausted");
  await spend(first, "a", true);
  expect(await spend(second, "b")).toBe("refused usage_budget_exhausted");
  expect(await spend(town, "c")).toBe("refused usage_budget_exhausted");
  expect(await spend(other, "d")).toBe("admitted");
  await truth("UPDATE clockgrove.usage_budgets SET max_quantity = 2");
  expect(await spend(second, "b")).toBe("admitted");
  await truth(
    `UPDATE clockgrove.usage_budgets SET max_quantity = 9;
     INSERT INTO clockgrove.world_modes (tenant_id, world_id, timeline_id, space_id, mode, principal_id)
     VALUES (${townPlace}, 'paused', 'host')`,
  );
  expect(await spend(first, "e")).toBe("refused world_mode_paused");
  expect(await spend(other, "f")).toBe("admitted");

  // What a world refuses is what its own mode and its town's refuse between them.
  const modeOf = async (own: string, towns: string) => {
    const rows = await truth(
      `SET session_replication_role = replica;
       INSERT INTO clockgrove.world_modes AS x (tenant_id, world_id, timeline_id, space_id, mode, reason, principal_id)
         SELECT '${TOWN}', w, tl, '${space}', m, CASE WHEN m <> 'active' THEN r END, 'host' FROM (VALUES
           ('${first.worldId}', '${first.timelineId}', '${own}', 'own'),
           ('${town.worldId}', '${town.timelineId}', '${towns}', 'towns')) AS set_modes(w, tl, m, r)
         ON CONFLICT (tenant_id, world_id, timeline_id, space_id) DO UPDATE SET mode = excluded.mode, reason = excluded.reason;
       SELECT concat_ws(' ', mode, reason) FROM clockgrove.world_mode('${TOWN}', '${first.worldId}', '${first.timelineId}', '${space}')`,
    );
    return rows.trim().split("\n").at(-1);
  };
  for (const [own, towns, both] of [
    ["active", "active", "active"],
    ["restricted", "active", "restricted own"],
    ["active", "read_only", "read_only towns"],
    ["restricted", "paused", "paused towns"],
    ["read_only", "restricted", "paused own"],
  ] as const)
    expect(await modeOf(own, towns), `${own} in a ${towns} town`).toBe(both);
}, 60_000);
