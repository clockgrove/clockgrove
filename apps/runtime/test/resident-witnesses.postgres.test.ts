// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4
// test-claim: A resident answers from the light at each visitor act, even after the light changes.
import { visitorsOf } from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlWorldOwnerReader,
  visitorWitnessed,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { describeScene } from "../src/actor-model.js";
import { livingSceneOf } from "../src/observation.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("remembers anonymous footsteps and only the handling done in light", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, authorization, identity, target, route } = await visitorFixture(
      fixture,
      "dark",
    );
    const scope = { ...target, partitionId: route.partitionId, spaceId: route.spaceId };
    const actorId = "beacon.master";
    const digest = () =>
      withClient(fixture.environment, async (client: PostgreSqlClient) => {
        const stored = await new PostgreSqlWorldOwnerReader(client).hydrate(authorization, scope);
        const { state } = stored.document;
        const body = visitorsOf(state).body(identity)!;
        const visit = await visitorWitnessed(
          client,
          authorization,
          { ...scope, ...identity },
          body,
          stored.coveredHeadSequence,
          actorId,
        );
        return describeScene(livingSceneOf(scope, state), state, { actorId }, visit)
          .digest.split("\n")
          .filter((line) => line.startsWith("You ") || line.startsWith("The visitor "));
      });
    const objectId = "beacon.hammer";
    const arrival = "You heard someone arrive.";
    expect((await submit("join")).value.status).toBe("committed");
    expect(await digest()).toEqual([arrival]);
    const handle = async (kind: string, revision: bigint) => {
      expect((await submit("handle-" + revision, { kind, objectId }, revision)).value.status).toBe(
        "committed",
      );
    };
    await handle("pickup", 0n);
    expect(await digest()).toEqual([arrival]);
    await handle("drop", 1n);
    expect(
      (
        await submit(
          "light",
          { action: { kind: "light", target: objectId } },
          null,
          identity,
          "visitor.sense",
        )
      ).value.status,
    ).toBe("committed");
    expect(await digest()).toEqual([arrival]);
    await handle("pickup", 2n);
    expect(await digest()).toEqual([
      arrival,
      "You saw the visitor speaking to you pick up an object.",
    ]);
    await handle("drop", 3n);
    expect(await digest()).toEqual([
      arrival,
      "You saw the visitor speaking to you drop an object.",
    ]);
  });
});
