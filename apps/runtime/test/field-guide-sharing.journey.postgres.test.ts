import { decodeConversationSession, type RunWalk } from "@clockgrove/contracts";
import { expect, it } from "vitest";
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
        await owner.sql(`
        UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe'), privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}';
        INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id)
          SELECT DISTINCT tenant_id,'principal-outsider' FROM clockgrove.world_memberships;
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
        const open = async (actorId: string) => {
          const result = await owner.request(
            "/v1/runtime/conversations/create",
            { version: 1, ...owner.scope, actorId },
            member,
          );
          expect(result.status, JSON.stringify(result.body)).toBe(200);
          return decodeConversationSession(result.body).sessionId;
        };
        const elderSession = await open(author);
        const kitSession = await open(kit);
        const talk = async (sessionId: string, messageId: string, text: string) => {
          const response = await owner.request(
            "/v1/runtime/talk",
            { version: 1, ...owner.scope, sessionId, messageId, text },
            member,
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
          owner.sql(`SELECT payload::text FROM clockgrove.cognitive_events
          WHERE actor_id='fixture.keeper' AND event_type='BeliefRevised'
            AND payload->'proposition'->>'subject'='fixture.den'
            AND payload->'proposition'->>'relation'='shelters'
            AND payload->'provenance'->>'acquisition'='testimony' ORDER BY actor_sequence LIMIT 1`);
        expect(await kitTestimony()).toBe("");
        const granted = await use(elderSession, "share-first", "guide.share", {
          ...edition,
          recipients: [kit],
        });
        expect(granted, JSON.stringify(granted)).toMatchObject({
          tool: "guide.share",
          status: "succeeded",
        });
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
          sourceIndex: 0,
        });
        expect(expansion).toMatchObject({
          status: "succeeded",
          result: { availability: "private" },
        });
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

        await expect.poll(kitTestimony).not.toBe("");
        const existingTestimony = await kitTestimony();
        expect(JSON.parse(existingTestimony)).toMatchObject({
          provenance: { ownerActorId: kit, acquisition: "testimony", epistemic: "hearsay" },
        });
        expect(
          await use(elderSession, "share-second", "guide.share", {
            documentId,
            version: 2,
            recipients: [kit],
          }),
        ).toMatchObject({ status: "succeeded" });
        expect(
          await use(elderSession, "revoke-first", "guide.revoke", {
            ...edition,
            recipients: [kit],
          }),
        ).toMatchObject({ status: "succeeded" });
        const freshKit = await open(kit);
        expect((await use(freshKit, "first-after-revoke", "guide.read", edition)).status).toBe(
          "failed",
        );
        const stillShared = await use(freshKit, "second-after-revoke", "guide.read", {
          documentId,
          version: 2,
        });
        expect(stillShared.status).toBe("succeeded");
        expect(JSON.stringify(stillShared.result)).toContain("Shelter in fixture.porch.");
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
