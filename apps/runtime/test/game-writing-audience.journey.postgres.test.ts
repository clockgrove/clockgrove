// test-tier: 1
// test-seconds: 10
// test-claim: A game ending can publish ordinary writing to strangers but cannot reuse private consent.
// test-reason: Exercises signed tickets, the Worker and PostgreSQL birth copies with a scripted judge.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  lighthouseSource,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { PERSON, privateWorld, startPrivateWorld } from "./private-world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("checks ending writing for strangers even after private confirmation", async ({
  onTestFinished,
}) => {
  vi.stubEnv("MODERATION_SHADOW_CONFIG", JSON.stringify({ modelAlias: "judge", model: "j/j" }));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const directory = await mkdtemp(join(tmpdir(), "carryover-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await writePack(
    directory,
    await lighthouseSource((policy) => ({
      ...policy,
      games: [
        {
          id: "race",
          name: "Race",
          about: "Find the hall.",
          players: { min: 1, max: 1 },
          start: { on: "world" },
          endings: [
            {
              id: "home",
              name: "Home",
              how: "Reach the hall.",
              says: "Home again.",
              when: { is: "player-in", space: policy.entrySpaceId },
              result: "win",
              world: "stops",
              carryover: { kind: "writing", space: policy.entrySpaceId, maxLength: 8, keep: 1 },
            },
          ],
        },
      ],
    })),
  );
  await runNativeWorldOwnerJourney(
    directory,
    async (town) => {
      const first = await startPrivateWorld(town, true);
      const { tenantId } = town.scope;
      await town.sql(
        `UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=2 WHERE tenant_id='${tenantId}'`,
      );
      await first.act("visitor.join", {}, PERSON);
      const write = (text: string) =>
        first.post("private-worlds/carryover", { gameId: "game-1", text }, PERSON);
      // The same words can be confirmed for friends, but a later world can admit anyone.
      const text = "555-0100";
      const privateAnswer = await first.post(
        "say",
        {
          actorId: "beacon.master",
          messageId: "hello",
          text,
        },
        PERSON,
      );
      expect(privateAnswer.body).toMatchObject({
        outcome: "confirm",
        confirmation: expect.any(String),
      });
      const refused = { error: "personal-details", outcome: "refused", kinds: ["phone_number"] };
      expect(await write(text)).toMatchObject({ status: 422, body: refused });
      const retry = await town.fetch(
        new Request(new URL("/v1/runtime/private-worlds/carryover", await town.origin()), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${await town.token(PERSON)}`,
            "X-Clockgrove-Personal-Details": (privateAnswer.body as { confirmation: string })
              .confirmation,
          },
          body: JSON.stringify({ version: 1, ...first.scope, gameId: "game-1", text }),
        }),
      );
      expect(retry.status).toBe(422);
      expect(await retry.json()).toMatchObject(refused);
      expect(await town.sql("SELECT count(*) FROM clockgrove.game_writings")).toBe("0");
      const shared = await write("Lamp 🕯️!");
      expect(shared.status, JSON.stringify(shared.body)).toBe(200);
      const next = await town.request(
        "/v1/runtime/private-worlds/start",
        {
          version: 1,
          ...town.scope,
          key: "second",
          entry: "anyone",
        },
        PERSON,
      );
      expect(next.status).toBe(200);
      const second = await privateWorld(
        town,
        (next.body as { world: typeof town.scope }).world,
        "second",
      );
      await second.act("visitor.join", {});
      const look = await second.post("visitors/state");
      expect(look.body).toMatchObject({
        description: expect.stringContaining("Written here: “Lamp 🕯️!”"),
      });
    },
    {
      referenceModel: true,
      modelTransport: async (request) => {
        const body = await request.text();
        const { questions } = JSON.parse(body) as {
          questions: Record<string, { type: string; criteria?: object }>;
        };
        return Response.json({
          answers: Object.fromEntries(
            Object.entries(questions).map(([name, { type, criteria }]) => [
              name,
              type === "boolean"
                ? {
                    type,
                    probability: Number(name === "phone_number" && body.includes("555-0100")),
                  }
                : { type, choice: Object.keys(criteria ?? {})[0] },
            ]),
          ),
        });
      },
    },
  );
});
