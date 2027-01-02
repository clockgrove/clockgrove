// test-tier: 1
// test-seconds: 4.5
// test-claim: A hosted resident told something untrue goes to look, and why follows from the act
//   back to the telling
// test-reason: A real-stack journey (native owner, PostgreSQL, HTTP surface): runs after each merge
//   to main.

import { decodeCanonicalNode } from "@clockgrove/application";
import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/belief-acts.journey.postgres.test.ts";
const HOUR = 3_600_000n;
const telling = {
  type: "social.tell",
  recipientId: "fixture.keeper",
  subjectId: "fixture.snack-dish",
  relation: "is-at",
  placeId: "fixture.cedar-hollow",
};

it.skipIf(isNativeWorldOwnerChild())(
  "sends a resident to look where it was wrongly told, and explains the act",
  () => runNativeWorldOwnerProcess(FILE, "fixture/reference+wants", { timeoutMs: 180_000 }),
  240_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "follows the act back to the telling",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        await owner.sql(
          `UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-command','runtime:world-inspect','runtime:world-observe'])),privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","conversation","operator_evidence"]}'`,
        );
        const post = (path: string, fields: object) =>
          owner.request(path, { version: 1, ...owner.scope, ...fields });
        const json = async (sql: string) =>
          JSON.parse(await owner.sql(`SELECT coalesce((${sql})::text, 'null')`));
        const settle = () =>
          owner.request(`/scene/perception-passes?${new URLSearchParams(owner.scope)}`, null);
        let at = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
        const acted = async () => {
          for (let hour = 0; hour < 24; hour += 1) {
            at += HOUR;
            const command = advanceCommand(owner.world, `advance-${at}`, at, null);
            const answer = await owner.submit(command);
            expect(answer.status, JSON.stringify(answer.body)).toBe(200);
            expect(JSON.stringify(answer.body)).not.toContain('"beliefRef"');
            await settle();
            const act = await json(
              "SELECT json_build_object('eventId', event_id, 'payload', payload) FROM clockgrove.events WHERE event_type = 'belief.acted' ORDER BY partition_sequence LIMIT 1",
            );
            if (act !== null)
              return {
                eventId: act.eventId,
                payload: (decodeCanonicalNode(act.payload.kernelEvent) as { payload: object })
                  .payload as { beliefRef: string },
              };
          }
          throw new Error("no act on a belief in a day");
        };

        const session = await post("/v1/runtime/conversations/create", {
          actorId: "fixture.companion",
        });
        const told = await post("/v1/runtime/talk", {
          sessionId: decodeConversationSession(session.body).sessionId,
          messageId: "where-the-dish-is",
          text: `fixture:use world.command ${JSON.stringify(telling)}`,
        });
        expect(told.status, JSON.stringify(told.body)).toBe(200);
        expect(decodeTalkReceipt(told.body).command).toMatchObject({ status: "committed" });
        await settle();

        const act = await acted();
        expect(act.payload).toMatchObject({
          actorId: telling.recipientId,
          act: "look-for",
          objectId: telling.subjectId,
          placeId: telling.placeId,
          outcome: "missing",
        });
        const why = await post("/v1/runtime/decision-cognition", { eventId: act.eventId });
        expect(why.status, JSON.stringify(why.body)).toBe(200);
        const source = await json(
          "SELECT to_json(event_id) FROM clockgrove.events WHERE event_type = 'social.told'",
        );
        expect(why.body).toMatchObject({
          status: "available",
          eventId: act.eventId,
          objectId: telling.recipientId,
          revisions: [
            {
              ref: act.payload.beliefRef,
              read: true,
              payload: { proposition: { subject: telling.subjectId, object: telling.placeId } },
              episode: { perceptions: [{ source: { eventId: source, eventType: "social.told" } }] },
            },
          ],
        });
        // The public inspectors show the act and its choice, and name neither the belief nor its worth.
        const chain = await post("/v1/runtime/causal-chain", {
          version: undefined,
          schemaVersion: 1,
          eventId: act.eventId,
        });
        expect(chain.status, JSON.stringify(chain.body)).toBe(200);
        const shown = JSON.stringify(chain.body);
        expect(shown).toContain('"look-for"');
        expect(shown).not.toContain('"beliefRef"');
        expect(shown).not.toContain(act.payload.beliefRef);
        // The seen place undid the belief, and the telling itself is no act to explain.
        expect(
          await json(
            `SELECT payload->'status' FROM clockgrove.cognitive_events WHERE event_type = 'BeliefRevised' AND payload->'proposition'->>'object' = '${telling.placeId}' ORDER BY (payload->>'revision')::int DESC LIMIT 1`,
          ),
        ).toBe("contradicted");
        expect((await post("/v1/runtime/decision-cognition", { eventId: source })).status).toBe(
          404,
        );
      },
      { ruleExecution: "skip" },
    );
  },
  180_000,
);
