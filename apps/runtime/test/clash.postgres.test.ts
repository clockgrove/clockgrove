// test-tier: 0
// test-seconds: 10
// test-claim: Installed groups clash on declared facts, with consent, disclosed seeded odds and local news

import { replayVisitorEvent } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { restoreNamedRandomState, visitorsOf } from "@clockgrove/kernel";
import {
  type PostgreSqlClient,
  PostgreSqlPlaceJournal,
  PostgreSqlWorldOwnerReader,
  presentVisitors,
} from "@clockgrove/persistence";
import { parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { readScenePerceptions } from "../src/scene-perceptions.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("settles a clash after disclosing the odds and tells those in earshot", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const {
      sql,
      submit,
      authorization,
      target,
      route,
      identity: reader,
    } = await visitorFixture(fixture, "clash");
    const seen = <T>(read: (client: PostgreSqlClient) => Promise<T>) =>
      withClient(fixture.environment, read);
    const scope = { ...target, partitionId: route.partitionId, spaceId: route.spaceId };
    const read = () =>
      seen(
        async (client) =>
          (await new PostgreSqlWorldOwnerReader(client).hydrate(authorization, scope)).document,
      );
    const watch = (who: typeof reader, request: { after: bigint } | { presence: true }) => {
      const { tenantId, worldId, timelineId } = target;
      const audience = { tenantId, worldId, timelineId, spaceId: route.spaceId };
      const context = constructTrustedExecutionContext({
        version: 1,
        ...audience,
        ...who,
        ...testPlayerCaller,
        roles: ["member"],
        grants: ["runtime:world-command", "runtime:world-observe"],
        privacyCeiling: authorization.privacyCeiling,
        correlationId: "leave",
        requestId: "leave",
        codeVersion: "test",
        protocolVersion: 1,
      });
      const interest = { selection: null, conversation: false, operator: false };
      return seen((client) =>
        readScenePerceptions(
          client,
          new PostgreSqlWorldOwnerReader(client),
          context,
          {
            principalId: who.principalId,
            acknowledgedRevision: null,
            connectionVersion: 1,
            audience: { ...audience, privacyClass: "public_scene", interest },
          },
          { describe: false, cues: [], ...request },
        ),
      );
    };

    await submit("arrive");
    const before = await read();
    const head = BigInt(await sql("SELECT covered_head_sequence FROM clockgrove.partition_states"));
    const fight = (id: string, odds: string) =>
      submit(
        id + odds.replace("/", "-"),
        { action: { kind: "amount-clash", id, odds } },
        null,
        reader,
        "visitor.commons",
      );
    expect((await fight("protected", "none")).value).toMatchObject({
      status: "refused",
      refusal: { code: "no-harm" },
    });
    expect((await fight("crossing", "none")).value).toMatchObject({
      status: "refused",
      refusal: { code: "odds", reason: expect.stringContaining("50%") },
    });
    expect(await read()).toEqual(before);
    const done = await fight("crossing", "50/50");
    expect(done.value).toMatchObject({
      status: "committed",
      clash: {
        left: { pressure: 5, protection: 2, quantity: 3, extra: false },
        right: { pressure: 6, protection: 0, quantity: 7, extra: true },
      },
    });
    const after = await read();
    expect(restoreNamedRandomState(after.randomState).clash?.draws).toBe(1n);
    expect(
      after.state.entities.find((e) => e.objectId === "beacon.axe-01")?.resource?.quantity,
    ).toBe(17);
    expect(
      after.state.entities.find((e) => e.objectId === "beacon.hammer")?.resource?.quantity,
    ).toBe(7);
    expect(done.events.reduce(replayVisitorEvent, before.state)).toEqual(after.state);
    expect((await watch(reader, { after: head })).frames).toContainEqual(
      expect.objectContaining({
        description: "Two groups clash. The first loses 3 (guard), the second 7 (rider).",
      }),
    );
    expect((await fight("plain", "none")).value).toMatchObject({
      status: "committed",
      clash: { left: { quantity: 1 }, right: { quantity: 5 } },
    });
    expect((await read()).randomState).toBe(after.randomState);
  });
});
