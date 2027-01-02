// test-tier: 1
// test-seconds: 10
// test-claim: A living turn reports decision and answer calls, including failures, with end-to-end time.
// test-reason: Requires a guest act and owner inspection of persisted client reports.
import { expect, it } from "vitest";
import { LivingWorldClient, runLivingTurn } from "../../../packages/client/src/index.js";
import { guestWorlds, poster } from "./guest-shared-world.js";

it("records each model attempt and the time of a whole living turn", async ({ onTestFinished }) => {
  const { client, world } = await (await guestWorlds(onTestFinished))("turns", true);
  const play = new LivingWorldClient(client);
  const joined = await play.join({ allowSkip: true });
  if (!joined.ok) throw new Error(joined.reason);
  const { token, look } = joined.value;
  let time = 100;
  const common = {
    token,
    look,
    app: "storyteller",
    version: "1",
    tool: "walk",
    words: "Go north",
    now: () => time,
  };
  const turn = await runLivingTurn(play, {
    ...common,
    async decide({ words, look, call }) {
      expect(words).toBe("Go north");
      expect(look.place.id).toBe("beacon.hall");
      time += 3;
      const exit = await call({ feature: "parse", requestedModel: "small" }, async () => {
        time += 11;
        return {
          value: "north",
          usage: {
            servedModel: "small-v2",
            inputTokens: 7,
            outputTokens: 2,
            firstTextMs: 6,
            costUsd: 0.000004,
          },
        };
      });
      return { kind: "go", exit };
    },
    async answer({ result, call }) {
      expect(result).toMatchObject({
        ok: true,
        value: { look: { place: { id: "beacon.gallery" } }, outcome: { status: "committed" } },
      });
      expect(result).not.toHaveProperty("value.token");
      time += 5;
      await expect(
        call({ feature: "describe", requestedModel: "large" }, async () => {
          time += 13;
          throw new Error("provider unavailable");
        }),
      ).rejects.toThrow("provider unavailable");
      return call({ feature: "describe", requestedModel: "backup" }, async () => {
        time += 17;
        return { value: "Voilà" };
      });
    },
  });
  expect(turn.answer).toBe("Voilà");
  await expect(
    runLivingTurn(play, {
      ...common,
      words: "Fly?",
      async decide({ call }) {
        return call<never>({ feature: "parse", requestedModel: "small" }, async () => {
          time += 19;
          throw new Error("offline");
        });
      },
      async answer() {
        throw new Error("unexpected answer");
      },
    }),
  ).rejects.toThrow("offline");
  const response = await poster(world.origin)(
    "/v1/runtime/model-calls/search",
    { version: 1, ...world.scope, clientReports: {}, limit: 10 },
    world.owner.credential,
  );
  expect(await response.json()).toMatchObject({
    clientReports: {
      reports: [
        {
          operation: "not-understood",
          words: "Fly?",
          elapsedMs: 19,
          modelCalls: [{ feature: "parse", requestedModel: "small", failed: true, latencyMs: 19 }],
        },
        {
          operation: "play_act",
          act: "go",
          reportId: turn.reportId,
          elapsedMs: 49,
          answerBytes: 6,
          modelCalls: [
            {
              feature: "parse",
              requestedModel: "small",
              servedModel: "small-v2",
              inputTokens: 7,
              outputTokens: 2,
              firstTextMs: 6,
              costUsd: 0.000004,
              latencyMs: 11,
            },
            {
              feature: "describe",
              requestedModel: "large",
              failed: true,
              latencyMs: 13,
              costUsd: null,
            },
            { feature: "describe", requestedModel: "backup", latencyMs: 17 },
          ],
        },
      ],
    },
  });
});
