import { allowDecision, executeWorldCommand } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlWorldCommandJournal, replayVisitorAnchor } from "@clockgrove/persistence";
import { decodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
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

it("records only authorized visitor transitions and resumes the replayed lighthouse anchor", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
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
    const submit = (key: string, exit?: string) => {
      const base = advanceCommand(world, key, 0n, null);
      const attribution = {
        ...base.attribution,
        ...identity,
        effectiveActorId: identity.personaId,
      };
      const command = {
        ...base,
        attribution,
        type: exit === undefined ? "visitor.join" : "visitor.move",
        payload: { schemaVersion: 1, ...(exit === undefined ? {} : { exit }) },
      };
      return withClient(fixture.environment, (client) =>
        executeWorldCommand(
          {
            ...commandRequest(provisioned, command),
            authorization,
            authorityDecision: allowDecision({
              ...target,
              commandId: command.commandId,
              attribution,
              inputs: {
                ...identity,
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
            visitors: { policy, contentHash: world.behavior.contentHash },
          },
        ),
      );
    };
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
