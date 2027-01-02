// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2
// test-claim: Ten fixture actions through the recorded referee gateway have exact local effects and
//   receipt costs.
import { decodeCanonicalNode, type VisitorRefereePayload } from "@clockgrove/application";
import { expect, it } from "vitest";
import { recordedResponse, scenarios } from "./referee-scenarios.js";
import { advanceCommand } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

const qualify = process.env.CLOCKGROVE_QUALIFY_REFEREE === "1";
const key = qualify && process.env.VERCEL_AI_GATEWAY_API_KEY;

// Give operator calls the native harness deadline. Recorded runs use the normal tier limit.
it(
  "bounds and prices every scripted visitor action in the lighthouse hall",
  key ? { timeout: 120_000 } : {},
  async () => {
    const prompts: string[] = [];
    const pair = { toolId: "beacon.hammer", targetId: "beacon.desk" };
    const attempts = key
      ? scenarios
      : [
          ...scenarios,
          {
            action: "Scratch deeper into the desk with the hammer.",
            reply: JSON.stringify({ proposal: { kind: "mark", grade: 2, ...pair } }),
            expected: { changed: true, reason: "The tool left a mark on the target.", mark: 2 },
          },
        ];
    async function modelTransport(request: Request) {
      const scenario = attempts[prompts.length];
      // Words that name no thing are a choice from the list; a named pair is ruled on as before.
      const chooses = prompts.length >= scenarios.length;
      const route = chooses ? "decision-model" : "language-model";
      if (!scenario || request.url !== `https://ai-gateway.vercel.sh/v4/ai/${route}`)
        throw new Error("Unexpected referee request");
      const body = await request.text();
      prompts.push(body);
      if (chooses) {
        const { criteria } = JSON.parse(body).questions.q as { criteria: Record<string, string> };
        const choice = Object.keys(criteria).find((label) =>
          criteria[label]!.startsWith(`Grade 2 mark with ${pair.toolId} on ${pair.targetId}`),
        );
        return Response.json({
          answers: { q: { type: "choice", choice }, next: { type: "choice", choice: "none" } },
          usage: { inputTokens: 100, outputTokens: 2 },
          providerMetadata: { gateway: { cost: "0.0014" } },
        });
      }
      if (!key) return recordedResponse(scenario.reply);
      const headers = new Headers(request.headers);
      headers.set("authorization", `Bearer ${key}`);
      return fetch(request.url, {
        method: "POST",
        headers,
        body,
        redirect: "error",
        signal: request.signal,
      });
    }
    await runNativeWorldOwnerJourney(
      "fixture+visitors",
      async (owner) => {
        const join = await owner.submit({
          ...advanceCommand(owner.world, "arrive", 0n, null),
          type: "visitor.join",
          payload: { schemaVersion: 1, name: "River Pine" },
        });
        expect(join.status).toBe(200);
        // Same one-dollar fixture allowance as the visitor receipt journey.
        await owner.sql(
          `INSERT INTO clockgrove.referee_budgets(tenant_id,world_id,enabled,limit_microusd) VALUES ('${owner.scope.tenantId}','${owner.scope.worldId}',true,1000000)`,
        );
        const reserved = async () =>
          Number(await owner.sql("SELECT spent_microusd FROM clockgrove.referee_budgets"));
        const impossible = await owner.submit({
          ...advanceCommand(owner.world, "impossible", 0n, 0n),
          type: "visitor.referee",
          payload: {
            schemaVersion: 1,
            toolId: pair.targetId,
            onlyNamed: true,
            action: "Try using the desk.",
          },
        });
        expect(decodeCanonicalNode(impossible.body)).toMatchObject({
          events: [],
          value: { refusal: { code: "invalid_output" } },
        });
        expect(prompts).toHaveLength(0);
        expect(await reserved()).toBe(0);
        let revision = 0n;
        for (const [index, { action, expected }] of attempts.entries()) {
          const id = `attempt-${index}`;
          const eventId = `${id}:event:0`;
          const before = await reserved();
          const result = await owner.submit({
            ...advanceCommand(owner.world, id, 0n, revision),
            type: "visitor.referee",
            payload: {
              schemaVersion: 1,
              ...(index < scenarios.length && pair),
              action: key ? action : `River Pine says: ${action}`,
            },
          });
          expect(result.status, action).toBe(200);
          expect(prompts).toHaveLength(index + 1);
          expect(prompts[index]).toContain(action);
          if (!key) {
            expect(prompts[index]).not.toContain("River Pine");
            expect(prompts[index]).toMatch(/Player_[a-f0-9]{32} says:/u);
          }
          const answer = decodeCanonicalNode(result.body);
          expect(answer).toMatchObject({ events: [{ eventId, type: "visitor.referee" }] });
          const [
            {
              payload: { effect, outcome },
            },
          ] = (answer as { events: [{ payload: VisitorRefereePayload }] }).events;
          const { receipt, pair: chosen } = JSON.parse(
            await owner.sql(
              `SELECT inputs->'referee' FROM clockgrove.authority_decisions WHERE command_id='${id}'`,
            ),
          );
          expect(chosen).toEqual(pair);
          expect(receipt).toMatchObject({
            callId: eventId,
            ...(index < scenarios.length
              ? { attempts: [{ outcome: "completed" }] }
              : { alias: "shared.referee", outcome: "completed" }),
          });
          expect(receipt.costMicrousd).toBeGreaterThan(0);
          // The world's allowance was charged no less than the call came to.
          expect((await reserved()) - before).toBeGreaterThanOrEqual(receipt.costMicrousd);
          if (outcome.changed) {
            expect([1, 2, 3]).toContain(outcome.mark);
            expect(effect.transition).toEqual({
              spaceId: "beacon.hall",
              targetId: "beacon.desk",
              condition: { mark: outcome.mark, damageEventId: eventId },
            });
            revision++;
          } else {
            expect(effect.transition).toBeNull();
          }
          expect(effect.revision).toBe(String(revision));
          if (!key) {
            expect(outcome).toEqual({
              ...expected,
              ...(expected.changed && pair),
              disclosure: { voiceMode: "interpreted", text: "AI decision" },
            });
            expect(receipt.costMicrousd).toBe(1400);
          }
          if (qualify)
            process.stdout.write(
              `${JSON.stringify({ action, decision: outcome, costMicrousd: receipt.costMicrousd })}\n`,
            );
        }
      },
      { modelTransport },
    );
  },
);
