// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4
// test-claim: Carrying the only light away leaves the hall as last seen on the visitor's map.
import { VISITOR_SENSE } from "@clockgrove/application";
import { decodeVisitorMap } from "@clockgrove/contracts/client";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("keeps the hall and its exits as last seen after carrying the light away", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, sql, target, route, identity, authorization } = await visitorFixture(
      fixture,
      "dark",
    );
    const { tenantId, worldId, timelineId } = target;
    const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
    const context = constructTrustedExecutionContext({
      version: 1,
      ...scope,
      ...identity,
      ...testPlayerCaller,
      roles: ["member"],
      grants: ["runtime:world-command", "runtime:world-observe"],
      privacyCeiling: authorization.privacyCeiling,
      correlationId: "map",
      requestId: "map",
      codeVersion: "test",
      protocolVersion: 1,
    });
    const map = () =>
      withClient(
        fixture.environment,
        async (client) =>
          decodeVisitorMap(await new PostgreSqlCommandOwner(client).visitorMap(scope, context))
            .places,
      );
    await submit("join");
    expect(await map()).toEqual([
      { spaceId: "beacon.hall", name: "Darkness", light: "dark", exits: [] },
    ]);
    await submit(
      "light",
      { action: { kind: "light", target: "beacon.hammer" } },
      null,
      identity,
      VISITOR_SENSE,
    );
    const revision = async () =>
      BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
    await submit("take", { kind: "pickup", objectId: "beacon.hammer" }, await revision());
    expect((await map())[0]?.light).toBe("illuminated");
    await submit("north", "north", await revision());
    expect(await map()).toEqual([
      {
        spaceId: "beacon.hall",
        name: "Lighthouse hall",
        light: "illuminated",
        exits: [
          { name: "north", taken: true, to: "beacon.gallery" },
          { name: "east", taken: false },
        ],
      },
      {
        spaceId: "beacon.gallery",
        name: "Chart gallery",
        light: "ambient",
        exits: [
          { name: "south", taken: false, to: "beacon.hall" },
          { name: "up", taken: false },
        ],
      },
    ]);
  });
});
