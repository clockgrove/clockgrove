// test-tier: 1
// test-seconds: 3
// test-claim: The day report counts the actor’s deeds and witnesses’ memories once and none for a distant resident.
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

it("counts private writes for the witness and listener but none for a distant resident", async () => {
  const world = await placesWorld({ places: 3, perceive: true });
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const provisioned = await provisionTestWorld(fixture, world, "principal-places");
    const sql = truthOf(fixture);
    await withClient(fixture.environment, async (client) => {
      const artifacts = new PostgreSqlArtifactStore(client);
      const { act, owner, scopeOf, deliver } = placeOwners(
        client,
        provisioned,
        sql,
        async (result) => {
          await recordCommittedPerceptions(client, artifacts, result);
        },
      );
      const end = world.birth.state.simulationTime + day;
      const throughMs = world.birth.state.simulationTime + 1n;
      for (const index of [0, 1]) await owner.advanceBy(scopeOf(room(index)), { throughMs });
      const result = await act(
        0,
        "hide",
        "containment.put",
        {
          objectId: coin(0),
          containerId: satchel(0),
        },
        traveller(0),
      );
      expect(result.value.status).toBe("committed");
      const residents = [traveller(0), traveller(1), traveller(2)];
      expect((await townWrites(sql, residents, end)).byResident[traveller(0)]).toEqual({
        physical: 1,
        cognitive: 1,
        episodes: 0,
        total: 2,
      });
      const leave = await act(0, "leave", "place.depart", {
        objectId: traveller(0),
        toSpaceId: room(1),
        reason: "To tell the neighbour.",
      });
      expect(leave.value.status).toBe("committed");
      await deliver();
      const tell = await act(
        1,
        "tell",
        "social.tell",
        {
          recipientId: traveller(1),
          subjectId: coin(0),
          relation: "is-at",
          placeId: satchel(0),
        },
        traveller(0),
      );
      expect(tell.value.status).toBe("committed");
      const report = await townWrites(sql, residents, end);
      expect(report.byResident).toEqual({
        [traveller(0)]: { physical: 7, cognitive: 3, episodes: 0, total: 10 },
        [traveller(1)]: { physical: 0, cognitive: 4, episodes: 1, total: 4 },
        [traveller(2)]: { physical: 0, cognitive: 0, episodes: 0, total: 0 },
      });
      expect(report.cognitive).toBe(7);
      expect(report.total).toBe(report.shared + 14);
      expect((await townWrites(sql, residents, end + day)).total).toBe(0);
    });
  });
});
