import {
  type ContextInspection,
  decodeConversationSession,
  type RunWalk,
  type TalkReceipt,
} from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { advanceCommand, truthOf } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/memory-answers.journey.postgres.test.ts";
const MEMBER = "local-reader-session";
const KEEPER = "fixture.keeper";
const COMPANION = "fixture.companion";
const QUESTION = "Is the snack dish still full?";
const BELIEF = "belief fixture.snack-dish relieves-hunger fixture.keeper (active, confidence 7500)";
const EPISODE =
  "episode resource.consumed fixture.keeper fixture.snack-dish in fixture.neighborhood";

it.skipIf(isNativeWorldOwnerChild())(
  "owns PostgreSQL and workerd for a world with a disclosure policy",
  async () => {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", {
      prepare: async (fixture) => {
        await truthOf(fixture)(
          `UPDATE clockgrove.world_memberships
                SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY[
                      'runtime:world-observe', 'runtime:world-command', 'runtime:world-inspect'])),
                    privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation",
                      "private_cognition","operator_evidence"]}'`,
        );
      },
    });
  },
  120_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "answers from the speaker's admitted memories and records the withheld rule",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const post = (path: string, fields: object) =>
        owner.request(path, { version: 1, ...owner.scope, ...fields }, MEMBER);
      // The reference memory-answers plan starts with this advance and a meal from the dish.
      const mealTime = 8_700_000_000n;
      const advance = await owner.submit(
        advanceCommand(owner.world, "before-meal", mealTime, null, {
          // The scenario's fast-forward step uses the kernel's full per-call budgets.
          maxInputs: 1024,
          maxEvents: 4096,
        }),
      );
      expect(advance.status, JSON.stringify(advance.body)).toBe(200);
      const revision = BigInt(
        await owner.sql("SELECT revision::text FROM clockgrove.partition_states"),
      );
      const meal = {
        ...advanceCommand(owner.world, "meal", mealTime, revision),
        type: "resource.consume",
        payload: {
          schemaVersion: 1,
          objectId: "fixture.snack-dish",
          consumerId: KEEPER,
          kind: "food",
          quantity: 1,
        },
      };
      const eaten = await owner.submit(meal);
      expect(eaten.status, JSON.stringify(eaten.body)).toBe(200);
      await owner.request(`/scene/perception-passes?${new URLSearchParams(owner.scope)}`, null);
      expect(
        (
          await owner.sql(
            `SELECT count(*) FROM clockgrove.cognitive_search
            WHERE actor_id = '${KEEPER}' AND content IN ('${BELIEF}', '${EPISODE}')`,
          )
        ).trim(),
      ).toBe("2");

      const open = async (actorId: string) =>
        decodeConversationSession(
          (await post("/v1/runtime/conversations/create", { actorId })).body,
        ).sessionId;
      const ask = async (sessionId: string, messageId: string) => {
        const result = await post("/v1/runtime/talk", { sessionId, messageId, text: QUESTION });
        expect(result.status).toBe(200);
        return (result.body as TalkReceipt).reply.text;
      };
      const inspect = async (sessionId: string) => {
        const result = await post("/v1/runtime/context/inspect", { sessionId, turn: 1 });
        expect(result.status).toBe(200);
        const inspection = result.body as ContextInspection;
        expect(inspection.reassembledHash).toBe(inspection.manifest.manifestHash);
        return inspection.manifest;
      };

      const keeper = await open(KEEPER);
      const answer =
        "I remember: episode resource.consumed fixture.keeper fixture.snack-dish in fixture.neighborhood. I am withholding something I remember.";
      expect(await ask(keeper, "meal-1")).toBe(answer);
      const manifest = await inspect(keeper);
      expect(
        manifest.entries.filter(({ source }) => source === "belief" || source === "episode"),
      ).toEqual([
        expect.objectContaining({
          source: "belief",
          sourceId: expect.stringMatching(/^belief:[0-9a-f]{64}$/u),
          decision: "excluded",
          rule: "disclosure_withheld",
          policyRule: "meal-beliefs",
          tokens: 0,
          promptOrder: null,
        }),
        expect.objectContaining({
          source: "episode",
          sourceId: expect.stringMatching(/^episode:[0-9a-f]{64}$/u),
          decision: "included",
        }),
      ]);
      const run = await post("/v1/runtime/runs/inspect", { runId: manifest.runId });
      expect(run.status).toBe(200);
      const prompt = (run.body as RunWalk).runs[0]?.prompt;
      expect(prompt?.privacyClass).toBe("private_cognition");
      expect(prompt?.text).toContain(EPISODE);
      expect(prompt?.text).not.toContain(BELIEF);
      expect(JSON.parse(prompt?.text ?? "{}").withheld).toBe(1);
      expect(await ask(keeper, "meal-2")).toBe(answer);

      const companion = await open(COMPANION);
      expect(await ask(companion, "meal-1")).toBe("I don't know.");
      const other = await inspect(companion);
      expect(other.entries.map(({ source }) => source)).toEqual(["input"]);
    });
  },
  90_000,
);
