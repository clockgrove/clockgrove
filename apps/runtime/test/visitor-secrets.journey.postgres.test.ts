// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4
// test-claim: What a visitor holds in a closed hand and what they alone found, now rows of the
//   world's state, are in no answer another visitor is given and in no author's prompt, which
//   names no visitor either
import { VISITOR_SENSE } from "@clockgrove/application";
import { decodeOpaqueId, NO_SCENE_INTEREST } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlArtifactStore,
  type PostgreSqlClient,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { authoringView, compileAuthoringRequest } from "../src/authoring-compiler.js";
import { readGuestPerceptions, readVisitorPage } from "../src/guest-perceptions.js";
import {
  PostgreSqlAwaySummaryReader,
  PostgreSqlLivingSceneReader,
  PostgreSqlWorldStatusReader,
} from "../src/observation.js";
import { readScenePerceptions } from "../src/scene-perceptions.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { testPlayerCaller } from "./trusted-context.js";
import { PLANTED, visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

const text = (value: unknown) =>
  JSON.stringify(value, (_, part) => (typeof part === "bigint" ? String(part) : part));

it("answers another visitor without what is held or was found", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "planted");
    const { sql, submit, target, route, identity: finder, authorization } = world;
    const { tenantId, worldId, timelineId } = target;
    const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
    const other = {
      principalId: decodeOpaqueId("alice", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
    };
    const columns =
      "tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at";
    await sql(`INSERT INTO clockgrove_management.principals VALUES ('alice',NULL);
      INSERT INTO clockgrove.tenant_principals (tenant_id,principal_id) VALUES ('${tenantId}','alice');
      INSERT INTO clockgrove.world_memberships (${columns})
        SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',
          roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    const contextOf = (visitor: typeof finder, roles = ["member"]) =>
      constructTrustedExecutionContext({
        version: 1,
        ...scope,
        ...visitor,
        ...testPlayerCaller,
        roles,
        grants: ["runtime:world-command", "runtime:world-observe"],
        privacyCeiling: authorization.privacyCeiling,
        correlationId: "secrets",
        requestId: "secrets",
        codeVersion: "test",
        protocolVersion: 1,
      });
    const sense = (kind: string) => ({ action: { kind } });
    /** What `visitor` can read of the world now, by the name of the read. */
    const reads = (visitor: typeof finder) =>
      withClient(fixture.environment, async (client: PostgreSqlClient) => {
        const context = contextOf(visitor);
        const guest = contextOf(visitor, ["world-guest"]);
        const reader = new PostgreSqlWorldOwnerReader(client);
        const artifacts = new PostgreSqlArtifactStore(client);
        const owner = new PostgreSqlCommandOwner(client);
        const living = new PostgreSqlLivingSceneReader(reader);
        const page = (name: string) =>
          readVisitorPage(
            client,
            reader,
            artifacts,
            scope,
            guest,
            { name, cursor: null, maxEvents: 100 },
            "a secret for the cursor of this test",
          );
        return {
          look: await owner.look(scope, context),
          guestLook: await owner.look(scope, guest),
          map: await owner.visitorMap(scope, context),
          visitor: await owner.visitorContext(scope, context),
          scene: await living.observe(scope, context),
          relationships: await living.structuralRelationships(scope, context),
          status: await new PostgreSqlWorldStatusReader(client, reader).read(scope, context),
          away: await new PostgreSqlAwaySummaryReader(client, reader, artifacts).read(
            scope,
            context,
          ),
          feed: await readScenePerceptions(
            client,
            reader,
            context,
            {
              principalId: visitor.principalId,
              acknowledgedRevision: null,
              connectionVersion: 1,
              audience: { ...scope, privacyClass: "public_scene", interest: NO_SCENE_INTEREST },
            },
            { describe: true, cues: [], after: 0n, artifacts },
          ).then(({ start: _kept, ...sent }) => sent),
          guest: await readGuestPerceptions(client, reader, artifacts, scope, guest),
          speech: await page("visitor.speech"),
          arrived: await page("visitor.arrived"),
          place: await page("visitor.place"),
        };
      });

    // The finder feels along the wall and closes a hand on the relic before anyone else is here.
    await submit("finder-join");
    await submit("feel", sense("touch"), null, finder, VISITOR_SENSE);
    // The game that takes the finder in records two events of its own.
    await submit("take", { kind: "pickup", objectId: "beacon.hammer" }, 2n);
    await submit("away", "north");
    const answers: unknown[] = [await submit("other-join", undefined, null, other)];
    await submit("back", "south");
    await submit("greet", { text: "Hello again" }, null, finder, "visitor.say");
    answers.push(
      await reads(other),
      await submit("listen", sense("listen"), null, other, VISITOR_SENSE),
      await submit("reply", { text: "Who is there?" }, null, other, "visitor.say"),
      await submit("leave", "north", null, other),
      await submit("return", "south", null, other),
      await reads(other),
    );

    // The state holds both, and the finder is told of both: the search below looks for real values.
    const rows = await sql(
      "SELECT string_agg(row_key||value::text,' ') FROM clockgrove.partition_state_rows",
    );
    const planted = [PLANTED.held, PLANTED.found, "beacon.hammer", "beacon.desk"];
    const own = text(await reads(finder));
    for (const value of ["beacon.hammer", PLANTED.found]) expect(own).toContain(value);
    for (const value of ["heldBy", "beacon.desk", finder.worldMembershipId])
      expect(rows).toContain(value);
    const parts = await sql(
      "SELECT string_agg(held::text,' ') FROM clockgrove.partition_states held",
    );
    for (const value of ["vigil", finder.worldMembershipId]) expect(parts).toContain(value);
    // What an author's request shows a model holds the things, and nothing of who visits.
    let prompt = "";
    await sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-author')
      WHERE principal_id='alice'`);
    await withClient(fixture.environment, (client: PostgreSqlClient) =>
      compileAuthoringRequest({
        client,
        author: constructTrustedExecutionContext({
          ...contextOf(other),
          grants: ["runtime:world-author"],
        }),
        scope,
        gateway: {
          generateObject: async ({ system }: { system: string }) => {
            prompt = system;
            return { status: "failed", code: "refused", record: {} };
          },
        } as never,
        alias: "compiler",
        runId: "secrets",
        request: "Move the desk.",
        commandCatalog: { commands: [], commandEffects: [] },
      }),
    );
    expect(prompt).toContain("beacon.hammer");
    for (const value of [finder.worldMembershipId, finder.personaId, "heldBy", "discoveries"])
      expect(prompt, value).not.toContain(value);
    // Nor does it name them where a plot, a promise or a talk does.
    const { personaId } = finder;
    const shown = authoringView({
      visitors: [finder],
      entities: [],
      plots: [{ plotId: "bed", holderPersonaId: personaId, helpers: [{ personaId, uses: [] }] }],
      promises: [{ promiseId: "word", recipientId: personaId, deadline: 1n }],
      exchanges: [{ actorId: "keeper", personaId, until: 1n }],
      pursuits: [{ objectId: "keeper", visitorKey: "a key", spaceId: "mill", status: "found" }],
      addedLater: "nobody said this is safe",
    } as never);
    expect(shown).toMatchObject({ plots: [{ plotId: "bed" }], promises: [{ deadline: 1n }] });
    expect(Object.keys(shown).sort()).toEqual(["entities", "plots", "promises"]);
    expect(text(shown)).not.toContain(personaId);

    // The other visitor was told the finder is there, and what they said, but none of the rest.
    expect(text(answers)).toContain("Hello again");
    for (const value of [...planted, finder.worldMembershipId, "heldBy", "discoveries"])
      expect(text(answers), value).not.toContain(value);
  });
});
