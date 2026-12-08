import { computePayloadHash } from "@clockgrove/application";
import { type RunWalk } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { earnElderGuideEditions } from "./world-owner/earned-field-guide.js";
import { kit, member, openGuideTalk } from "./world-owner/guide-talk.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { elderKitPack } from "./world-owner/native-teaching.js";

const file = "apps/runtime/test/field-guide-sharing.journey.postgres.test.ts";
const operator = "outsider-session-token";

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
        const { open, talk, use, recipient } = await openGuideTalk(owner);
        const documentId = await owner.sql(
          "SELECT document_id FROM clockgrove.actor_documents WHERE kind='field-guide'",
        );
        const privateSources = [...editions[0]!.matchAll(/\[event:([^\]]+)\]/gu)].map(
          (match) => match[1]!,
        );
        expect(privateSources).toHaveLength(2);
        const edition = { documentId, version: 1 };
        const elderSession = await open(author, member);
        const kitSession = await open(kit, recipient);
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
          const lookup = { version: 1, ...owner.scope, runId: runId.run_id };
          const observation = await owner.request("/v1/runtime/runs/inspect", lookup, operator);
          expect(observation.status).toBe(200);
          expect((observation.body as RunWalk).runs[0]!.prompt!.text).toBeNull();
          // Model generation and guide reads use only the kit's original rights. Give the actual
          // participant inspector access to its own already-recorded prompt, then restore them.
          await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-inspect'),
            privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'
            WHERE principal_id='principal-guide-kit'`);
          let raw: string;
          try {
            const inspected = await owner.request("/v1/runtime/runs/inspect", lookup, recipient);
            expect(inspected.status, JSON.stringify(inspected.body)).toBe(200);
            const recorded = (inspected.body as RunWalk).runs[0]!.prompt!.text;
            if (recorded === null)
              throw new Error("kit could not inspect its recorded model input");
            raw = recorded;
          } finally {
            await owner.sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe'],
              privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}'
              WHERE principal_id='principal-guide-kit'`);
          }
          return JSON.parse(raw) as {
            untrusted: { source: string; version: number; text: string }[];
            governed: unknown[];
            protected: unknown[];
          };
        };

        expect(await use(kitSession, "before-share", "guide.read", edition)).toMatchObject({
          status: "failed",
          outcome_code: "guide_unavailable",
          result: { refused: "guide_unavailable" },
        });
        const audience = { audienceActorIds: [kit], recipientActorIds: [kit] };
        const granted = await use(elderSession, "share-first", "guide.share", {
          ...edition,
          ...audience,
        });
        expect(granted, JSON.stringify(granted)).toMatchObject({
          tool: "guide.share",
          status: "succeeded",
        });
        expect(
          await use(elderSession, "share-first", "guide.share", { ...edition, ...audience }),
        ).toEqual(granted);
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
        const audit = await owner.withSqlClient(
          async (client) =>
            (
              await client.query(
                `SELECT e.event_id,e.event_type,e.payload,e.payload_hash,e.principal_id,d.outcome,d.attribution,
            receipt.status,receipt.result FROM clockgrove.cognitive_events e
           JOIN clockgrove.authority_decisions d ON d.tenant_id=e.tenant_id AND d.command_id=e.command_id
            AND d.authority_decision_id=e.authority_decision_id
           JOIN clockgrove.command_receipts receipt ON receipt.tenant_id=d.tenant_id AND receipt.command_id=d.command_id
           WHERE e.tenant_id=$1 AND e.world_id=$2 AND e.timeline_id=$3 AND e.actor_id=$4
            AND e.payload->>'shareId'=$5 ORDER BY e.actor_sequence`,
                [
                  owner.scope.tenantId,
                  owner.scope.worldId,
                  owner.scope.timelineId,
                  author,
                  originalShare.id,
                ],
              )
            ).rows as {
              event_id: string;
              event_type: string;
              payload: Record<string, unknown>;
              payload_hash: string;
            }[],
        );
        expect(audit.map((row) => row.event_type)).toEqual([
          "FieldGuideShared",
          "FieldGuideShareRevoked",
        ]);
        for (const row of audit) {
          expect(row.payload_hash).toBe(computePayloadHash(row.payload));
          expect(row).toMatchObject({
            principal_id: "principal-runtime",
            outcome: "allow",
            status: "committed",
            attribution: { principalId: "principal-runtime", effectiveActorId: author },
            result: { shareId: originalShare.id },
          });
        }
        expect(audit[1]?.payload.provenance).toMatchObject({
          sources: [{ kind: "event", id: originalShare.event_id, revision: expect.any(Number) }],
        });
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
