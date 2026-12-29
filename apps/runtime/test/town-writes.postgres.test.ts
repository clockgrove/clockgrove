// test-tier: 1
// test-seconds: 3
// test-claim: The day report counts a witness's private journal writes once and none for a distant resident.
// test-reason: The real perception recorder and both journals need a disposable PostgreSQL world.

import { PostgreSqlArtifactStore } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { recordCommittedPerceptions } from "../src/perceptions.js";
import { coin, placeOwners, placesWorld, room, satchel, traveller } from "./places-fixture.js";
import { day, townWrites } from "./town-writes.js";
import { type DatabaseFixture, provisionTestWorld, truthOf, withClient } from "./world-fixture.js";

it("counts memories only for the resident who saw the coin put away", async () => {
  const world = await placesWorld({ places: 2, perceive: true });
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const provisioned = await provisionTestWorld(fixture, world, "principal-places");
    const sql = truthOf(fixture);
    await withClient(fixture.environment, async (client) => {
      const artifacts = new PostgreSqlArtifactStore(client);
      const { act, owner, scopeOf } = placeOwners(client, provisioned, sql, async (result) => {
        await recordCommittedPerceptions(client, artifacts, result);
      });
      const end = world.birth.state.simulationTime + 1n;
      await owner.advanceBy(scopeOf(room(0)), { throughMs: end });
      const result = await act(0, "hide", "containment.put", {
        objectId: coin(0),
        containerId: satchel(0),
      });
      expect(result.value.status).toBe("committed");
      const residents = [traveller(0), traveller(1)];
      const report = await townWrites(sql, residents, end);
      expect(report.byResident).toEqual({
        [traveller(0)]: { physical: 0, cognitive: 3, episodes: 1, total: 3 },
        [traveller(1)]: { physical: 0, cognitive: 0, episodes: 0, total: 0 },
      });
      expect(report.total).toBe(report.shared + 3);
      expect((await townWrites(sql, residents, end + day)).total).toBe(0);
    });
  });
});
