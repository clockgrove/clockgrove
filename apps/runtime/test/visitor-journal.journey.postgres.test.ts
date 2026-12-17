import {
  allowDecision,
  executeWorldCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  verifyPartitionReplay,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  currentVisitorInventory,
  PostgreSqlArtifactStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldCommandJournal,
  PostgreSqlWorldProvisioningStore,
  replayVisitorAnchor,
} from "@clockgrove/persistence";
import { createSimulatorPackPorts } from "@clockgrove/simulator";
import { decodeResource, parseVisitorPolicy, validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  packWorld,
  provisionTestWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

async function visitorFixture(fixture: DatabaseFixture) {
  await applyMigrations(fixture.tools, fixture.environment);
  const source = await buildVisitorWorldSource();
  const packed = await packWorld(source);
  if (!packed.behavior) throw new Error("missing fixture behavior");
  const world = { ...packed, behavior: packed.behavior };
  const provisioned = await provisionTestWorld(fixture, world, "reader");
  const {
    partition: { target, route },
  } = provisioned;
  const sql = truthOf(fixture);
  const policy = parseVisitorPolicy(
    decodeResource(source.resources["policies/visitors.json"]!, "visitors.json"),
  );
  const authorization = {
    ...provisioned.authorization,
    callerKind: "person" as const,
    authentication: {
      method: "issuer-token" as const,
      issuer: "fixture",
      authenticatedAt: 0,
      expiresAt: 1000,
    },
  };
  const identity = {
    principalId: authorization.principalId,
    worldMembershipId: decodeOpaqueId("reader-member", "WorldMembershipId"),
    personaId: decodeOpaqueId("reader-persona", "WorldPersonaId"),
  };
  await sql(`INSERT INTO clockgrove.world_memberships (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
    VALUES ('${target.tenantId}','${target.worldId}','${target.timelineId}','${route.spaceId}','reader','reader-member','reader-persona',ARRAY['member'],ARRAY['runtime:world-command'],'${JSON.stringify(authorization.privacyCeiling)}',now())`);
  const validated = await validateWorldPack(
    source,
    createSimulatorPackPorts({ sha256: sha256Hex }),
  );
  if (!validated.ok) throw new Error("invalid fixture");
  const submit = (
    key: string,
    input?: string | object,
    expected: bigint | null = null,
    actor = identity,
  ) => {
    const exit = typeof input === "string" ? input : undefined;
    const base = advanceCommand(world, key, 0n, expected);
    const attribution = {
      ...base.attribution,
      ...actor,
      effectiveActorId: actor.personaId,
    };
    const command = {
      ...base,
      attribution,
      type:
        typeof input === "object"
          ? "visitor.mobility"
          : exit === undefined
            ? "visitor.join"
            : "visitor.move",
      payload:
        typeof input === "object"
          ? { schemaVersion: 1, action: input }
          : { schemaVersion: 1, ...(exit === undefined ? {} : { exit }) },
    };
    return withClient(fixture.environment, (client) =>
      executeWorldCommand(
        {
          ...commandRequest(provisioned, command),
          authorization: { ...authorization, principalId: actor.principalId },
          authorityDecision: allowDecision({
            ...target,
            commandId: command.commandId,
            attribution,
            inputs: {
              ...actor,
              callerKind: authorization.callerKind,
              authentication: authorization.authentication,
              privacyCeiling: authorization.privacyCeiling,
              roles: [decodeOpaqueId("member", "RoleId")],
              grants: [decodeOpaqueId("runtime:world-command", "GrantRef")],
            },
          }),
        },
        {
          journal: new PostgreSqlWorldCommandJournal(client),
          behavior: provisioned.behavior,
          visitors: {
            policy,
            spaceDefinitions: validated.value.spaces,
            contentHash: world.behavior.contentHash,
          },
        },
      ),
    );
  };
  return { sql, submit, authorization, target, route, identity };
}

it("records only authorized visitor transitions and resumes the replayed lighthouse anchor", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit, authorization, target, route, identity } = await visitorFixture(fixture);
    const setCeiling = (ceiling: unknown) =>
      sql(
        `UPDATE clockgrove.world_memberships SET privacy_ceiling='${JSON.stringify(ceiling)}' WHERE principal_id='reader'`,
      );
    const publicOnly = { version: 1, allowedCategories: ["public_scene"] };
    for (const [key, ceiling] of Object.entries({
      object: { version: 1, allowedCategories: { public_scene: false } },
      unknown: { version: 1, allowedCategories: ["public_scene", "unknown"] },
      duplicate: { version: 1, allowedCategories: ["public_scene", "public_scene"] },
      version: { ...publicOnly, version: 2 },
      extra: { ...publicOnly, extra: true },
    })) {
      await setCeiling(ceiling);
      await expect(submit(key)).rejects.toThrow("You do not have permission to visit this world.");
    }
    await setCeiling(authorization.privacyCeiling);
    const joined = await submit("join");
    expect(joined.events).toMatchObject([
      { payload: { arrivals: ["beacon.master"], departures: [] } },
    ]);
    expect(joined.value).toMatchObject({
      visitorSpaceId: "beacon.hall",
      eventCount: 1,
    });
    expect((await submit("absent", "up")).value).toEqual({
      status: "refused",
      refusal: { code: "no-exit", reason: "There is no such exit here.", path: "payload" },
    });
    expect((await submit("store", "east")).value).toEqual({
      status: "refused",
      refusal: {
        code: "entry-denied",
        reason: "Only lighthouse staff may enter the oil store.",
        path: "payload",
      },
    });
    const north = await submit("walk", "north");
    expect(north.events).toMatchObject([
      {
        type: "VisitorTransition",
        attribution: {
          principalId: "reader",
          worldMembershipId: "reader-member",
          personaId: "reader-persona",
          authorityDecisionId: "authority:walk",
        },
        payload: {
          kind: "moved",
          departures: ["beacon.master"],
          arrivals: ["beacon.pilot"],
          fromSpaceId: "beacon.hall",
          exit: "north",
          spaceId: "beacon.gallery",
        },
      },
    ]);
    expect(
      await sql(
        "SELECT outcome FROM clockgrove.authority_decisions WHERE authority_decision_id='authority:walk'",
      ),
    ).toBe("allow");
    const tower = await submit("climb", "up");
    expect(tower.value).toMatchObject({ visitorSpaceId: "beacon.tower" });
    expect(await submit("walk", "north")).toEqual(north);
    expect((await submit("resume")).value).toMatchObject({
      visitorSpaceId: "beacon.tower",
      eventCount: 0,
    });
    const replay = (through: bigint) =>
      withClient(fixture.environment, (client) =>
        replayVisitorAnchor(client, authorization, { ...target, ...route, ...identity }, through),
      );
    expect(await replay(north.events[0]!.partitionSequence)).toBe("beacon.gallery");
    expect(await replay(tower.events[0]!.partitionSequence)).toBe("beacon.tower");
    await sql(
      "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe'] WHERE principal_id='reader'",
    );
    await expect(submit("forbidden")).rejects.toThrow(
      "You do not have permission to visit this world.",
    );
    await sql(
      "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-command'] WHERE principal_id='reader'",
    );
    expect(await replay(tower.events[0]!.partitionSequence)).toBe("beacon.tower");
    await sql(
      `UPDATE clockgrove.worlds SET lifecycle_status='archived' WHERE tenant_id='${target.tenantId}' AND world_id='${target.worldId}'`,
    );
    await expect(replay(tower.events[0]!.partitionSequence)).rejects.toThrow(
      "You do not have permission to visit this world.",
    );
    expect(
      await sql("SELECT count(*) FROM clockgrove.events WHERE event_type='VisitorTransition'"),
    ).toBe("3");
  });
});

it("journals pickup, carrying and drop under the installed policies and replays the physical cut", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, submit, authorization, target, route, identity } = await visitorFixture(fixture);
    await submit("join");
    const pickup = (objectId: string) => ({ kind: "pickup", objectId });
    expect((await submit("desk", pickup("beacon.desk"))).value).toMatchObject({
      refusal: { code: "anchored" },
    });
    const alice = {
      principalId: decodeOpaqueId("alice", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
    };
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','alice');
    INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
    SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    await submit("hammer", pickup("beacon.hammer"));
    const gift = {
      kind: "give",
      objectId: "beacon.hammer",
      recipient: { kind: "persona", personaId: alice.personaId },
    };
    expect((await submit("absent", gift)).value).toMatchObject({ refusal: { code: "absent" } });
    await submit("alice-join", undefined, null, alice);
    expect((await submit("present", gift)).value).toMatchObject({ inventory: [] });
    expect(
      (
        await submit(
          "keeper",
          { ...gift, recipient: { kind: "character", objectId: "beacon.master" } },
          null,
          alice,
        )
      ).value,
    ).toMatchObject({ inventory: [] });
    await submit("alice-walk", "north", null, alice);
    const chair = await submit("chair", pickup("beacon.chair"));
    expect(chair.value).toMatchObject({ inventory: ["beacon.chair"] });
    expect((await submit("blocked", "north")).value).toMatchObject({
      refusal: { code: "space-only" },
    });
    await submit("drop-chair", { kind: "drop", objectId: "beacon.chair" });
    const objectId = "beacon.axe-01";
    const picked = await submit("pick", pickup(objectId));
    expect(await submit("pick", pickup(objectId))).toEqual(picked);
    const containerId = "beacon.chest";
    expect(
      (await submit("put", { kind: "placeInContainer", objectId, containerId })).value,
    ).toMatchObject({ inventory: [] });
    expect(
      (await submit("take", { kind: "removeFromContainer", objectId, containerId })).value,
    ).toMatchObject({ inventory: [objectId] });
    const crossed = await submit("carry", "north");
    expect(crossed.events[1]).toMatchObject({
      type: "visitor.mobility",
      payload: { kind: "crossSpace", objectIds: [objectId], action: { spaceId: "beacon.gallery" } },
    });
    const dropped = await submit("drop", { kind: "drop", objectId });
    expect(dropped.value).toMatchObject({ inventory: [] });
    const revision = BigInt((dropped.value as { revision: string }).revision);
    await expect(submit("stale", pickup(objectId), revision - 1n, alice)).rejects.toThrow();
    expect((await submit("reclaim", pickup(objectId), revision, alice)).value).toMatchObject({
      inventory: [objectId],
    });
    await submit("climb", "up", null, alice);
    expect((await submit("private", { kind: "drop", objectId }, null, alice)).value).toMatchObject({
      refusal: {
        code: "policy-denied",
        reason: "Visitors cannot drop carried objects here under private-lantern-room@3.",
      },
    });
    expect(
      await sql(
        `SELECT command_id,attribution->>'personaId',outcome,inputs#>>'{mobility,kind}',inputs#>>'{mobility,objectIds,0}',inputs#>>'{mobility,versions,-1,policyId}',inputs#>>'{mobility,versions,-1,policyVersion}' FROM clockgrove.authority_decisions WHERE command_id IN ('pick','carry','drop','private') ORDER BY command_id`,
      ),
    ).toBe(
      [
        "carry|reader-persona|allow|crossSpace|beacon.axe-01|lighthouse|1",
        "drop|reader-persona|allow|drop|beacon.axe-01|lighthouse|1",
        "pick|reader-persona|allow|pickup|beacon.axe-01|lighthouse|1",
        "private|alice-persona|deny|drop|beacon.axe-01|private-lantern-room|3",
      ].join("\n"),
    );
    await withClient(fixture.environment, async (client) => {
      const scope = { ...target, ...route, ...identity };
      expect(
        await currentVisitorInventory(
          client,
          authorization,
          scope,
          crossed.events[1]!.partitionSequence,
        ),
      ).toEqual([objectId]);
      expect(
        await currentVisitorInventory(
          client,
          authorization,
          scope,
          dropped.events[0]!.partitionSequence,
        ),
      ).toEqual([]);
      const replay = await verifyPartitionReplay(authorization, scope, "exact", {
        snapshots: new PostgreSqlSnapshotStore(client),
        artifacts: new PostgreSqlArtifactStore(client),
        events: new JournalRangeReader(
          new PostgreSqlJournalRangeSource(client, authorization),
          JOURNAL_EVENT_REGISTRY,
        ),
        birth: new PostgreSqlWorldProvisioningStore(client),
        decodeResource,
      });
      expect(replay.mismatches).toEqual([]);
    });
  });
});
