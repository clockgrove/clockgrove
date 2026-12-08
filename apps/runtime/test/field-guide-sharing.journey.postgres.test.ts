import { beliefPolicyOf, relationshipPolicyOf } from "@clockgrove/application";
import { decodeConversationSession, type RunWalk } from "@clockgrove/contracts";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { TEST_ISSUER } from "../local/test-issuer.js";
import { fixtureIssuer } from "./living-hall-fixture.js";
import { earnElderGuideEditions } from "./world-owner/earned-field-guide.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { elderKitPack } from "./world-owner/native-teaching.js";

const file = "apps/runtime/test/field-guide-sharing.journey.postgres.test.ts";
const member = "local-reader-session";
const operator = "outsider-session-token";
const kit = "fixture.keeper";

it.skipIf(isNativeWorldOwnerChild())(
  "shares an exact elder edition with the kit",
  () => runNativeWorldOwnerProcess(file, elderKitPack),
  120_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "reads attributed advice, withholds elder-only sources, and ends new access on revocation",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const { author, editions } = await earnElderGuideEditions(owner);
        const recipient = await (await fixtureIssuer()).mint("field-guide-kit-subject");
        await owner.sql(`
        UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe'), privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}';
        INSERT INTO clockgrove_management.principals VALUES ('principal-guide-kit',NULL);
        INSERT INTO clockgrove_management.identity_links VALUES
          ('${TEST_ISSUER}','field-guide-kit-subject','identity-guide-kit','principal-guide-kit',NULL);
        INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id)
          SELECT tenant_id,p FROM clockgrove.world_memberships
          CROSS JOIN unnest(ARRAY['principal-outsider','principal-guide-kit']) AS p
          WHERE principal_id='principal-runtime';
        INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,
          membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          SELECT tenant_id,world_id,timeline_id,space_id,'principal-guide-kit','membership-guide-kit',
            'persona-guide-kit',roles,ARRAY['runtime:world-observe'],privacy_ceiling,now()
          FROM clockgrove.world_memberships WHERE principal_id='principal-runtime';
        INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,
          membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          SELECT tenant_id,world_id,timeline_id,space_id,'principal-outsider','membership-outsider',
            'persona-outsider',roles,ARRAY['runtime:world-inspect'],
            '{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}',now()
          FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`);
        const documentId = await owner.sql(
          "SELECT document_id FROM clockgrove.actor_documents WHERE kind='field-guide'",
        );
        const privateSources = [...editions[0]!.matchAll(/\[event:([^\]]+)\]/gu)].map(
          (match) => match[1]!,
        );
        expect(privateSources).toHaveLength(2);
        const edition = { documentId, version: 1 };
        const participants = new Map<string, string>();
        const open = async (actorId: string, credential: string) => {
          const result = await owner.request(
            "/v1/runtime/conversations/create",
            { version: 1, ...owner.scope, actorId },
            credential,
          );
          expect(result.status, JSON.stringify(result.body)).toBe(200);
          const sessionId = decodeConversationSession(result.body).sessionId;
          participants.set(sessionId, credential);
          return sessionId;
        };
        const elderSession = await open(author, member);
        const kitSession = await open(kit, recipient);
        const talk = async (sessionId: string, messageId: string, text: string) => {
          const credential = participants.get(sessionId);
          if (credential === undefined) throw new Error("unknown fixture session");
          const response = await owner.request(
            "/v1/runtime/talk",
            { version: 1, ...owner.scope, sessionId, messageId, text },
            credential,
          );
          expect(response.status, JSON.stringify(response.body)).toBe(200);
        };
        const use = async (
          sessionId: string,
          messageId: string,
          capability: string,
          input: object,
        ) => {
          await talk(sessionId, messageId, `fixture:use ${capability} ${JSON.stringify(input)}`);
          return owner.withSqlClient(async (client) => {
            const proposal = await client.query(
              `SELECT s.tool,s.status,s.outcome_code,s.capability_evidence->'result' AS result
          FROM clockgrove.run_steps s JOIN clockgrove.agent_runs r USING(tenant_id,session_id,run_id)
          WHERE r.session_id=$1 AND r.input_message_id=$2 AND s.kind='world_command_proposal'`,
              [sessionId, messageId],
            );
            expect(proposal.rows).toHaveLength(1);
            return proposal.rows[0] as {
              tool: string;
              status: string;
              outcome_code: string;
              result: unknown;
            };
          });
        };
        const prompt = async (sessionId: string, messageId: string) => {
          await talk(sessionId, messageId, "What rain shelter advice has the elder shared?");
          const runId = await owner.withSqlClient(
            async (client) =>
              (
                await client.query(
                  "SELECT run_id FROM clockgrove.agent_runs WHERE session_id=$1 AND input_message_id=$2",
                  [sessionId, messageId],
                )
              ).rows[0] as { run_id: string },
          );
          const observation = await owner.request(
            "/v1/runtime/runs/inspect",
            { version: 1, ...owner.scope, runId: runId.run_id },
            operator,
          );
          expect(observation.status).toBe(200);
          const raw = (observation.body as RunWalk).runs[0]!.prompt!.text!;
          return JSON.parse(raw) as {
            untrusted: { source: string; version: number; text: string }[];
            governed: unknown[];
            protected: unknown[];
          };
        };

        const kitTestimony = () =>
          owner.sql(`SELECT jsonb_build_object('writer',principal_id,'payload',payload)::text FROM clockgrove.cognitive_events
          WHERE actor_id='fixture.keeper' AND event_type='BeliefRevised'
            AND payload->'proposition'->>'subject'='fixture.den'
            AND payload->'proposition'->>'relation'='shelters'
            AND payload->'provenance'->>'acquisition'='testimony' ORDER BY actor_sequence LIMIT 1`);
        expect(await kitTestimony()).toBe("");
        expect(await use(kitSession, "before-share", "guide.read", edition)).toMatchObject({
          status: "failed",
          outcome_code: "guide_unavailable",
          result: { refused: "guide_unavailable" },
        });
        const policies = owner.world.birth.resources
          .filter((r) => r.kind === "policies")
          .map(({ id, version, bytes, path }) => ({
            id,
            version,
            value: decodeResource(bytes, path),
          }));
        const beliefPolicy = beliefPolicyOf(policies);
        const relationshipPolicy = relationshipPolicyOf(policies);
        const priorTrust = await owner.withSqlClient(async (client) => {
          const result = await client.query(
            `SELECT (payload->>'magnitude')::integer AS magnitude,(payload->>'simulationTime')::double precision AS time
             FROM clockgrove.cognitive_events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
               AND actor_id=$4 AND event_type='RelationshipRevised' AND payload->>'fromActorId'=$4
               AND payload->>'toActorId'=$5 AND payload->>'type'='trust'
            ORDER BY actor_sequence DESC LIMIT 1`,
            [owner.scope.tenantId, owner.scope.worldId, owner.scope.timelineId, kit, author],
          );
          return result.rows[0] as { magnitude: number; time: number } | undefined;
        });
        const testimonyConfidence = (time: number) => {
          const magnitude =
            priorTrust === undefined
              ? relationshipPolicy.strangerTrust
              : Math.max(
                  0,
                  priorTrust.magnitude -
                    Math.floor((time - priorTrust.time) / relationshipPolicy.decayIntervalMs) *
                      relationshipPolicy.types.trust.decay,
                );
          return Math.floor((beliefPolicy.testimonyConfidence * magnitude) / 10000);
        };
        expect(
          testimonyConfidence(
            Number(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events")),
          ),
        ).toBeGreaterThan(0);
        const audience = { audienceActorIds: [kit], recipientActorIds: [kit] };
        const granted = await use(elderSession, "share-first", "guide.share", {
          ...edition,
          ...audience,
        });
        expect(granted, JSON.stringify(granted)).toMatchObject({
          tool: "guide.share",
          status: "succeeded",
        });
        const originalShare = await owner.withSqlClient(async (client) => {
          const { rows } = await client.query(
            `SELECT event_id,payload->>'shareId' AS id,principal_id,payload->'provenance'->>'ownerActorId' AS owner FROM clockgrove.cognitive_events
            WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4 AND event_type='FieldGuideShared'
              AND payload->>'documentId'=$5 AND payload->'version'='1'::jsonb`,
            [owner.scope.tenantId, owner.scope.worldId, owner.scope.timelineId, author, documentId],
          );
          expect(rows).toEqual([
            {
              event_id: expect.any(String),
              id: expect.any(String),
              principal_id: "principal-runtime",
              owner: author,
            },
          ]);
          return rows[0] as { id: string; event_id: string };
        });
        const outside = await use(elderSession, "outside-declared-audience", "guide.share", {
          ...edition,
          audienceActorIds: [kit],
          recipientActorIds: ["fixture.dependent"],
        });
        expect(outside).toMatchObject({ status: "failed", outcome_code: "invalid_input" });
        const read = await use(kitSession, "read-first", "guide.read", edition);
        expect(read).toMatchObject({ tool: "guide.read", status: "succeeded" });
        const visible = JSON.stringify(read.result);
        for (const expected of [
          author,
          "Shelter in fixture.den.",
          "7500",
          "While this shelter remains available in rain",
        ])
          expect(visible).toContain(expected);
        for (const source of privateSources) expect(visible).not.toContain(source);
        const expansion = await use(kitSession, "source-in-first", "guide.read", {
          ...edition,
          citationOrdinal: 1,
        });
        expect(expansion.status).toBe("succeeded");
        expect(JSON.stringify(expansion.result)).toMatch(/private|withheld|unavailable/iu);
        for (const source of privateSources)
          expect(JSON.stringify(expansion.result)).not.toContain(source);
        const second = await use(kitSession, "unshared-second", "guide.read", {
          documentId,
          version: 2,
        });
        expect(second.status).toBe("failed");
        const received = await prompt(kitSession, "kit-understands");
        const admitted = received.untrusted.find((entry) =>
          entry.text.includes("Shelter in fixture.den."),
        );
        expect(admitted).toMatchObject({ version: 1 });
        expect(JSON.stringify([received.governed, received.protected])).not.toContain(
          "Shelter in fixture.den.",
        );
        for (const source of privateSources) expect(JSON.stringify(received)).not.toContain(source);

        const pass = await owner.request(
          `/scene/perception-passes?${new URLSearchParams(owner.scope)}`,
          null,
        );
        expect(pass.status).toBe(200);
        await expect.poll(kitTestimony).not.toBe("");
        const existingTestimony = await kitTestimony();
        expect(JSON.parse(existingTestimony)).toMatchObject({
          writer: `system:world:${owner.scope.worldId}`,
          payload: {
            provenance: { ownerActorId: kit, acquisition: "testimony", epistemic: "hearsay" },
          },
        });
        expect(
          await use(elderSession, "share-second", "guide.share", {
            documentId,
            version: 2,
            ...audience,
          }),
        ).toMatchObject({ status: "succeeded" });
        expect(
          await use(elderSession, "revoke-first", "guide.revoke", { shareId: originalShare.id }),
        ).toMatchObject({ status: "succeeded" });
        const freshKit = await open(kit, recipient);
        expect((await use(freshKit, "first-after-revoke", "guide.read", edition)).status).toBe(
          "failed",
        );
        const stillShared = await use(freshKit, "second-after-revoke", "guide.read", {
          documentId,
          version: 2,
        });
        expect(stillShared.status).toBe("succeeded");
        expect(JSON.stringify(stillShared.result)).toContain("Shelter in fixture.porch.");
        const firstBelief = JSON.parse(existingTestimony).payload;
        expect(firstBelief.confidence).toBe(testimonyConfidence(firstBelief.simulationTime));
        const retained = await owner.withSqlClient(
          async (client) =>
            (
              await client.query(
                `WITH RECURSIVE cited(id,revision) AS (
             SELECT source->>'id',(source->>'revision')::int
               FROM jsonb_array_elements($1::jsonb) source
             UNION
             SELECT source->>'id',(source->>'revision')::int
               FROM cited c JOIN clockgrove.cognitive_events e
                 ON e.tenant_id=$2 AND e.world_id=$3 AND e.timeline_id=$4 AND e.event_id=c.id
               CROSS JOIN LATERAL jsonb_array_elements(e.payload->'provenance'->'sources') source
           )
           SELECT EXISTS(SELECT 1 FROM cited WHERE id IN ($5,$6) OR (id=$7 AND revision=1)) AS attributed,
             EXISTS(SELECT 1 FROM clockgrove.cognitive_events e WHERE e.tenant_id=$2 AND e.world_id=$3
               AND e.timeline_id=$4 AND e.actor_id=$8 AND e.principal_id='principal-runtime'
               AND e.event_type='FieldGuideShareRevoked' AND e.payload->>'shareId'=$6) AS revoked`,
                [
                  JSON.stringify(firstBelief.provenance.sources),
                  owner.scope.tenantId,
                  owner.scope.worldId,
                  owner.scope.timelineId,
                  originalShare.event_id,
                  originalShare.id,
                  documentId,
                  author,
                ],
              )
            ).rows,
        );
        expect(retained).toEqual([{ attributed: true, revoked: true }]);
        expect(await kitTestimony()).toBe(existingTestimony);
        const after = await prompt(freshKit, "new-turn-after-revoke");
        expect(
          after.untrusted.some((entry) => entry.source === admitted!.source && entry.version === 1),
        ).toBe(false);
        for (const source of privateSources) expect(JSON.stringify(after)).not.toContain(source);
      },
      { ruleExecution: "on" },
    );
  },
  120_000,
);
