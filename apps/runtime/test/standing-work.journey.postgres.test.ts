// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Standing work uses its player's grant, object and elapsed time on either clock, recording private stops and replayable effects.
import { advanceDueWork, verifyPartitionReplay } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlDueWorkReader,
  PostgreSqlPlaceJournal,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { editVisitorPolicy } from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("ends work before its first completion on a rousing event", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, identity, sql, provisioned, visitors } = await visitorFixture(
      fixture,
      "standing",
      undefined,
      false,
      async (source) => {
        await editVisitorPolicy(source, (p) => ({ ...p, workActs: ["pickup"] }));
      },
    );
    await submit("join");
    await submit(
      "work",
      {
        instruction: {
          kind: "work",
          type: "visitor.mobility",
          payload: { action: { kind: "pickup", objectId: "beacon.hammer" } },
        },
      },
      null,
      identity,
      "visitor.stand",
    );
    await withClient(fixture.environment, (client) =>
      advanceDueWork(
        { ...provisioned.partition, through: provisioned.world.birth.state.simulationTime + 1000n },
        {
          journal: new PostgreSqlWorldCommandJournal(client),
          dueWork: new PostgreSqlDueWorkReader(client),
          behavior: { ...provisioned.behavior, visitorPolicyFor: async () => visitors.policy },
        },
      ),
    );
    expect(
      (
        await sql(
          "SELECT payload->>'ended' FROM clockgrove.events WHERE causation_id='work:event:0'",
        )
      ).trim(),
    ).toBe("The hour strikes.");
  });
});
for (const time of ["own", "play"] as const)
  it(`works by the clock and reports why it stopped (${time})`, async () => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const world = await visitorFixture(fixture, "amounts", undefined, false, async (source) => {
        for (const path of ["policies/clock.json", "policies/behavior.json"]) {
          const data = decodeResource(source.resources[path]!, path) as Json;
          if (path.includes("clock")) data.time = time;
          else Object.assign(data.policy.wellbeing, { thirstPerInterval: 7000 });
          source.resources[path] = encodeResource(data);
          source.manifest.policies.find((item: Json) => item.path === path).sha256 =
            await sha256Hex(source.resources[path]);
        }
        await editVisitorPolicy(source, (p) => ({
          ...p,
          playerNeeds: {},
          workActs: ["amount-divide"],
          actLengths: { "amount-divide": 2000 },
        }));
      });
      const { submit, sql, identity, provisioned, visitors, authorization, target, route } = world;
      const scope = { ...target, ...route };
      const start = BigInt(await sql("SELECT simulation_time FROM clockgrove.partition_states"));
      const objectId = "beacon.axe-01";
      const action = { kind: "amount-divide", objectId, quantity: 8 };
      const stand = (key: string, options: object = {}, place?: PostgreSqlPlaceJournal) =>
        submit(
          key,
          {
            instruction: { kind: "work", type: "visitor.commons", payload: { action }, ...options },
          },
          null,
          identity,
          "visitor.stand",
          target.timelineId,
          place,
        );
      const advance = async (ms: bigint) => {
        const answer = await withClient(fixture.environment, (client) =>
          advanceDueWork(
            { ...provisioned.partition, through: start + ms, settle: true },
            {
              dueWork: new PostgreSqlDueWorkReader(client),
              journal: new PostgreSqlWorldCommandJournal(client),
              behavior: {
                ...provisioned.behavior,
                visitorPolicyFor: async () => visitors.policy,
                spacesFor: async () => visitors.spaceDefinitions,
              },
            },
          ),
        );
        expect(
          answer.status,
          JSON.stringify(
            answer.commands.map((c) => c.value),
            (_, v) => (typeof v === "bigint" ? String(v) : v),
          ),
        ).toBe("advanced");
        expect(
          answer.commands
            .flatMap((c) => c.events)
            .some((event) => event.type === "visitor.standing" || event.type === "visitor.commons"),
        ).toBe(false);
      };
      const ended = async (key: string) =>
        (
          await sql(
            `SELECT payload->>'ended' FROM clockgrove.events WHERE causation_id='${key}:event:0' AND payload ? 'ended'`,
          )
        ).trim();
      const cuts = async () =>
        JSON.parse(
          await sql(
            "SELECT coalesce(json_agg(json_build_array(simulation_time::text,principal_id,causation_id) ORDER BY partition_sequence),'[]') FROM clockgrove.events WHERE event_type='visitor.commons' AND command_id LIKE 'trusted:%'",
          ),
        );
      await submit("join");
      expect(
        (await stand("other", { payload: { action: { kind: "amount-single", objectId } } }))
          .outcome,
      ).toBe("rejected");
      await withClient(fixture.environment, async (client) => {
        const place = new PostgreSqlPlaceJournal(client, { ownerGeneration: 0n });
        expect((await stand("cut", { count: 2 }, place)).outcome).toBe("committed");
        expect(await place.ready(scope)).toBe(true);
        const reader = place.dueWork(new PostgreSqlDueWorkReader(client));
        expect((await reader.pendingWork(authorization, scope))?.standingDueAt).toBe(start + 2000n);
      });
      const pending = () =>
        withClient(fixture.environment, (client) =>
          new PostgreSqlDueWorkReader(client).pendingWork(authorization, scope),
        );
      await advance(1000n);
      expect((await pending())?.nextDueAt).toBe(start + 2000n);
      const clock = await withClient(fixture.environment, (client) =>
        new PostgreSqlWorldOwnerReader(client).clockOwner(scope),
      );
      expect(clock?.policy.time).toBe(time === "play" ? "play" : undefined);
      expect(clock?.nextDueAt).toBe(start + 2000n);
      expect(await cuts()).toEqual([]);
      // One catch-up request must still perform two separately timed acts.
      await advance(4000n);
      expect(await cuts()).toEqual(
        ["2000", "4000"].map((ms) => [String(start + BigInt(ms)), "reader", "cut:event:0"]),
      );
      expect((await pending())?.standingDueAt).toBeUndefined();
      expect(await ended("cut")).toBe("You finished the work you asked for.");
      const owner = await withClient(fixture.environment, (client) =>
        new PostgreSqlWorldOwnerReader(client).hydrate(authorization, scope),
      );
      expect(
        owner.document.state.entities.find((e) => e.objectId === objectId)?.resource?.quantity,
      ).toBe(4);
      await stand("empty");
      await advance(6000n);
      expect(await ended("empty")).toBe("Take a whole number, and fewer than there are.");
      await stand("deadline", { until: String(start + 7000n) });
      await advance(7000n);
      expect(await ended("deadline")).toBe("The time you set for work has come.");
      await stand("revoked", { payload: { action: { ...action, quantity: 1 } } });
      await sql(
        "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe'] WHERE principal_id='reader'",
      );
      await advance(9000n);
      expect(await ended("revoked")).toBe("You can no longer act here.");
      await sql(
        "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-command','runtime:world-observe'] WHERE principal_id='reader'",
      );
      await advance(58000n);
      await stand("thirst", { payload: { action: { ...action, quantity: 1 } } });
      await advance(60000n);
      expect(await ended("thirst")).toBe("You are too thirsty to keep working.");
      expect(await cuts()).toHaveLength(2);
      await withClient(fixture.environment, async (client) => {
        const verifier = {
          ...authorization,
          principalId: decodeOpaqueId(`system:world:${target.worldId}`, "PrincipalId"),
        };
        const replay = await verifyPartitionReplay(
          verifier,
          scope,
          "exact",
          perceptionReplayPorts(client, new PostgreSqlArtifactStore(client), verifier),
        );
        expect(replay.mismatches).toEqual([]);
      });
    });
  });
