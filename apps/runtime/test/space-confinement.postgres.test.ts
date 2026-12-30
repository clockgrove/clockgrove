// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: A space member reads and writes private actor data only for actors placed in its
//   spaces, through the routes and directly under the runtime role; a member of every space keeps
//   world-wide reach
import type { ActorHouseholdView } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/space-confinement.postgres.test.ts";
const KEEPER = "fixture.keeper"; // placed in fixture.neighborhood, the first space
const FOOD = "fixture.household-food"; // placed in fixture.zz-household-store
const STORE = "fixture.zz-household-store";
const STORE_MEMBER = "outsider-session-token"; // principal-outsider, made a member of STORE only
const CEILING = '{"version":1,"allowedCategories":["public_scene","private_cognition"]}';

it.skipIf(isNativeWorldOwnerChild())(
  "owns the two-space confinement fixture",
  async () => {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference");
  },
  120_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "confines a space member's private actor reads and writes to actors placed in its spaces",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const grants = "ARRAY['runtime:world-inspect','runtime:actor-govern']";
      await owner.sql(`UPDATE clockgrove.world_memberships
          SET grants = grants || ${grants}, privacy_ceiling = '${CEILING}'
          WHERE principal_id = 'principal-runtime';
        INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id)
          VALUES ('${owner.scope.tenantId}', 'principal-outsider');
        INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id, space_id,
            principal_id, membership_id, persona_id, roles, grants, privacy_ceiling, committed_at)
          SELECT tenant_id, world_id, timeline_id, '${STORE}', 'principal-outsider',
            'membership-store', 'persona-store', roles, grants, privacy_ceiling, now()
            FROM clockgrove.world_memberships WHERE principal_id = 'principal-runtime'`);
      const call = (path: string, body: object, credential?: string, spaceId?: string) =>
        owner.request(
          `/v1/runtime/${path}`,
          { version: 1, ...owner.scope, ...(spaceId ? { spaceId } : {}), ...body },
          credential,
        );
      const goals = (actorId: string, content: string) => ({
        actorId,
        changeSetId: `goals-${actorId}-${content.length}`,
        operations: [{ op: "create", path: "goals.md", content }],
      });
      const read = (actorId: string, credential?: string, spaceId?: string) =>
        call("actor-documents/read", { actorId, path: "goals.md" }, credential, spaceId);

      // Each member writes its own space's actor.
      expect((await call("actor-documents/change", goals(KEEPER, "keep"))).status).toBe(200);
      const own = await call("actor-documents/change", goals(FOOD, "stay"), STORE_MEMBER, STORE);
      expect(own.status, JSON.stringify(own.body)).toBe(200);
      await owner.sql(`INSERT INTO clockgrove.cognitive_events (tenant_id, world_id, timeline_id,
          actor_id, actor_sequence, event_id, event_type, schema_version, simulation_time,
          privacy_class, payload, payload_hash, principal_id, command_id, authority_decision_id)
        SELECT tenant_id, world_id, timeline_id, '${KEEPER}', 1, 'test-relationship:keeper',
          'RelationshipRevised', 1, simulation_time, 'private_cognition',
          jsonb_build_object('relationshipId', 'test-edge:keeper', 'cause', 'evidence',
            'fromActorId', '${KEEPER}', 'toActorId', 'fixture.dependent', 'type', 'trust',
            'magnitude', 9500, 'revision', 1, 'provenance', jsonb_build_object(
              'ownerActorId', '${KEEPER}', 'epistemic', 'direct', 'acquisition', 'direct-perception',
              'policyVersion', 'fixture', 'modelVersion', 'none', 'sources', jsonb_build_array(
                jsonb_build_object('kind', 'event', 'id', event_id, 'revision', 1)))),
          'test-only', 'system:world:' || world_id, command_id,
          attribution->>'authorityDecisionId'
          FROM clockgrove.events WHERE event_type = 'WorldGenesisCreated';
        INSERT INTO clockgrove.actor_relationships (tenant_id, world_id, timeline_id, actor_id,
            relationship_id, to_actor_id, relationship_type, revision, revision_event_id,
            magnitude, payload, principal_id)
          SELECT tenant_id, world_id, timeline_id, actor_id, payload->>'relationshipId',
            payload->>'toActorId', 'trust', 1, event_id, 9500, payload, principal_id
          FROM clockgrove.cognitive_events WHERE event_id = 'test-relationship:keeper'`);

      // Membership in the store does not reach the neighbourhood's actor through the store.
      expect(await read(KEEPER, STORE_MEMBER, STORE)).toEqual({
        status: 404,
        body: { error: "document_not_found" },
      });
      const household = await call("actors/household", { actorId: KEEPER }, STORE_MEMBER, STORE);
      expect(household.status).toBe(200);
      expect(household.body).toMatchObject({ actorId: KEEPER, subjective: "withheld" });
      expect((household.body as ActorHouseholdView).edges.map(({ kind }) => kind)).not.toContain(
        "subjective",
      );
      const foreign = await call("actor-documents/change", goals(KEEPER, "x"), STORE_MEMBER, STORE);
      expect(foreign).toMatchObject({ status: 409, body: { error: "document_not_found" } });
      // It still reads its own space's actor; the neighbourhood member reads its own.
      expect((await read(FOOD, STORE_MEMBER, STORE)).body).toMatchObject({ content: "stay" });
      expect((await read(KEEPER)).body).toMatchObject({ content: "keep" });
      expect(
        (await call("actors/household", { actorId: KEEPER })).body as ActorHouseholdView,
      ).toMatchObject({
        subjective: "visible",
        edges: expect.arrayContaining([
          expect.objectContaining({ kind: "subjective", edgeId: "test-edge:keeper" }),
        ]),
      });

      // Direct SQL as the runtime role, under each principal's own authority.
      const visible = async (principal: string) =>
        (
          await owner.sql(`SET ROLE clockgrove_runtime;
          SELECT string_agg(DISTINCT actor_id || ':' || source, ',') FROM (
            SELECT set_config('app.tenant_id', '${owner.scope.tenantId}', false),
              set_config('app.principal_id', '${principal}', false),
              set_config('app.privacy_ceiling', '${CEILING}', false)) AS authority,
          LATERAL (SELECT actor_id, 'document' AS source FROM clockgrove.actor_documents
            UNION ALL SELECT actor_id, 'version' FROM clockgrove.actor_document_versions
            UNION ALL SELECT actor_id, 'cognition' FROM clockgrove.cognitive_events
            UNION ALL SELECT actor_id, 'relationship' FROM clockgrove.actor_relationships) AS row`)
        ).replace(/^SET\n/u, "");
      expect(await visible("principal-outsider")).toBe(`${FOOD}:document,${FOOD}:version`);
      expect(await visible("principal-runtime")).toBe(
        `${KEEPER}:cognition,${KEEPER}:document,${KEEPER}:relationship,${KEEPER}:version`,
      );
      // A member of every space keeps the world-wide reach.
      await owner.sql(`INSERT INTO clockgrove.world_memberships (tenant_id, world_id, timeline_id,
          space_id, principal_id, membership_id, persona_id, roles, grants, privacy_ceiling,
          committed_at)
        SELECT tenant_id, world_id, timeline_id, '${STORE}', principal_id, 'membership-wide',
          persona_id, roles, grants, privacy_ceiling, now()
          FROM clockgrove.world_memberships WHERE principal_id = 'principal-runtime'`);
      expect(await visible("principal-runtime")).toBe(
        `${FOOD}:document,${FOOD}:version,${KEEPER}:cognition,${KEEPER}:document,${KEEPER}:relationship,${KEEPER}:version`,
      );
    });
  },
  90_000,
);
