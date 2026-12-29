// test-tier: 0
// test-seconds: 15
// test-claim: A consenting player's moderated writing reaches only later births and stays fixed on replay.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import { PostgreSqlVisitorModeration } from "@clockgrove/persistence";
import { expect, it, vi } from "vitest";
import {
  lighthouseSource,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { PERSON, privateWorld, startPrivateWorld } from "./private-world-fixture.js";
import { testPlayerCaller } from "./trusted-context.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("freezes voluntary moderated game writings at birth", async ({ onTestFinished }) => {
  vi.stubEnv("MODERATION_SHADOW_CONFIG", JSON.stringify({ modelAlias: "judge", model: "j/j" }));
  onTestFinished(() => { vi.unstubAllEnvs(); });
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
  await runNativeWorldOwnerJourney(directory, async (town) => {
    const first = await startPrivateWorld(town, true);
    const { tenantId } = town.scope;
    await town.sql(
      `UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=4 WHERE tenant_id='${tenantId}'`,
    );
    const moderator = {
      ...testPlayerCaller,
      tenantId: decodeOpaqueId(tenantId, "TenantId"),
      principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
      privacyCeiling: decodePrivacyCeiling({
        version: 1,
        allowedCategories: ["public_scene", "conversation", "operator_evidence"],
      }),
    };
    await town.withSqlClient((client) =>
      new PostgreSqlVisitorModeration(client).configure(moderator, town.scope.worldId, ["lamp"]),
    );
    type Game = Awaited<ReturnType<typeof privateWorld>>;
    const start = async (key: string, entry = "one") => {
      const result = await town.request(
        "/v1/runtime/private-worlds/start",
        { version: 1, ...town.scope, key, entry },
        PERSON,
      );
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return privateWorld(town, (result.body as { world: typeof town.scope }).world, key);
    };
    const look = async (game: Game) => {
      const result = await game.post("visitors/look", {}, PERSON);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return (result.body as { description: string }).description;
    };
    const write = (game: Game, text: unknown, credential?: string) =>
      game.post("private-worlds/carryover", { gameId: "game-1", text }, credential);
    expect((await write(first, "early", PERSON)).status).toBe(409);
    await first.act("visitor.join", {}, PERSON);
    expect((await write(first, "outsider")).status).toBe(409);
    expect((await write(first, { name: "secret" }, PERSON)).status).toBe(400);
    expect((await write(first, "123456789", PERSON)).status).toBe(409);
    for (const [scope, mode] of [
      [first.scope, "read_only"],
      [town.scope, "paused"],
    ] as const) {
      await town.sql(`INSERT INTO clockgrove.world_modes
        (tenant_id,world_id,timeline_id,space_id,mode,principal_id)
        VALUES ('${tenantId}','${scope.worldId}','${scope.timelineId}','${scope.spaceId}','${mode}','principal-runtime')`);
      expect((await write(first, "held", PERSON)).status).toBe(409);
      await town.sql(
        `UPDATE clockgrove.world_modes SET mode='active' WHERE tenant_id='${tenantId}' AND world_id='${scope.worldId}'`,
      );
    }
    // The same words can be confirmed for friends, but a later world can admit anyone.
    const text = "555-0100";
    const privateAnswer = await first.post("say", {
      actorId: "beacon.master", messageId: "hello", text,
    }, PERSON);
    expect(privateAnswer.body).toMatchObject({ outcome: "confirm", confirmation: expect.any(String) });
    const refused = { error: "personal-details", outcome: "refused", kinds: ["phone_number"] };
    expect(await write(first, text, PERSON)).toMatchObject({ status: 422, body: refused });
    const retry = await town.fetch(new Request(new URL("/v1/runtime/private-worlds/carryover", await town.origin()), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${await town.token(PERSON)}`,
        "X-Clockgrove-Personal-Details": (privateAnswer.body as { confirmation: string }).confirmation,
      },
      body: JSON.stringify({version: 1, ...first.scope, gameId: "game-1", text}),
    }));
    expect(retry.status).toBe(422);
    expect(await retry.json()).toMatchObject(refused);
    expect(await town.sql("SELECT count(*) FROM clockgrove.game_writings")).toBe("0");
    const shared = await write(first, "Lamp 🕯️!", PERSON);
    expect(shared.status, JSON.stringify(shared.body)).toBe(200);
    expect((await write(first, "again", PERSON)).status).toBe(409);
    const reviews = await town.withSqlClient((client) =>
      new PostgreSqlVisitorModeration(client).queue(moderator, first.scope.worldId),
    );
    expect(reviews).toMatchObject([
      { speaker: "principal-outsider", text: "Lamp 🕯️!", flagged: true, targets: [] },
    ]);
    expect(await look(first)).not.toContain("Written here:");
    const second = await start("second", "anyone");
    await second.act("visitor.join", {}, PERSON);
    const before = await look(second);
    expect(before).toContain("Written here: “Lamp 🕯️!”");
    expect((await write(second, "Upstairs", PERSON)).status).toBe(200);
    const third = await start("third");
    await third.act("visitor.join", {}, PERSON);
    expect(await look(third)).toContain("Written here: “Upstairs”");
    expect(await look(third)).not.toContain("Lamp 🕯️!");
    // The third player declines. The next birth still has the second player's words.
    const fourth = await start("fourth");
    await fourth.act("visitor.join", {}, PERSON);
    expect(await look(fourth)).toContain("Written here: “Upstairs”");
    expect(await town.sql("SELECT count(*) FROM clockgrove.game_writings")).toBe("2");
    await town.sql(`BEGIN;
      SET LOCAL ROLE clockgrove_migrator;
      UPDATE clockgrove_birth.kept_worlds SET expiring=true
      WHERE tenant_id='${tenantId}' AND world_id='${first.scope.worldId}';
      SELECT clockgrove.delete_kept_worlds('${tenantId}',ARRAY['${first.scope.worldId}']);
      COMMIT`);
    expect(await town.sql("SELECT words FROM clockgrove.game_writings")).toBe("Upstairs");
    const replay = await expectHistoryReplayInert({ ...town, scope: second.scope });
    expect(replay.eventsApplied).toBeGreaterThan(0);
    expect(await look(await start("second", "anyone"))).toEqual(before);
  }, {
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
  });
});
