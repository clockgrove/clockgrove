// test-tier: 1
// test-seconds: 14
// test-claim: Private starts continue a town's deals, replay from birth and pay only earned ranked group points.
// test-reason: Exercise guest admission, actual hands and PostgreSQL birth reconstruction across two worlds.
import { birthRandomState, reconstructSeedProjectionHash } from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling, PRIVACY_CATEGORIES } from "@clockgrove/contracts";
import { restoreNamedRandomState, shuffleNamedRandomStream } from "@clockgrove/kernel";
import { PostgreSqlWorldProvisioningStore } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("continues the deal across games and births and refuses ranked claims", async ({
  onTestFinished,
}) => {
  const thingId = "beacon.hammer";
  const ids = ["oak", "ash", "elm", "yew", "pine", "fir", "lime", "beech"];
  const { call, fixture, world } = await (await guestWorlds(onTestFinished))(
    "deals",
    true,
    undefined,
    {
      time: "play",
      policy: {
        holdings: [
          {
            id: "trees",
            stream: "weather",
            game: "lift",
            pieces: ids.map((id) => ({ id, name: id })),
            deal: 3,
            outside: "count",
          },
        ],
        games: [
          {
            id: "lift",
            name: "Lift",
            about: "Try lifting.",
            players: { min: 1, max: 2 },
            start: { on: "players" },
            tests: [
              {
                id: "strength",
                act: { kind: "pickup", objectId: thingId },
                does: "Lift it.",
                good: { happens: true, words: "Easy." },
                fair: { happens: true, words: "Up." },
                poor: { happens: false, words: "Heavy." },
              },
            ],
            score: {
              name: "Style",
              shared: true,
              ranks: [{ score: 1, title: "Lifter" }],
              points: [
                { id: "clean", worth: 3, when: { is: "tried", test: "strength", result: "good" } },
                {
                  id: "first",
                  worth: 1,
                  group: true,
                  when: { is: "player-holds", thing: thingId },
                },
              ],
            },
            endings: [
              {
                id: "dark",
                name: "Dark",
                how: "Wait.",
                says: "Dark.",
                when: { is: "elapsed", ms: 3600000000 },
                result: "neither",
              },
            ],
          },
        ],
      },
    },
  );
  const ask = async (tool: string, args: Record<string, unknown>) => {
    const result = await call(tool, args);
    expect(result.error, result.text).toBe(false);
    return result.value;
  };
  const act = async (token: string, action: object) =>
    expect((await ask("play_act", { token, action })).outcome).toMatchObject({
      status: "committed",
    });
  const hand = async (token: string) =>
    (await ask("shared_look", { token })).holding.pieces.map(({ id }: { id: string }) => id);
  const deal = async (token: string) => {
    await act(token, { kind: "game-start", game: "lift" });
    return { gameId: (await ask("play_games", { token })).playing[0].id, cards: await hand(token) };
  };
  const first = await ask("start_world", { key: "first" });
  const one = await deal(first.token);
  const again = await ask("start_world", { token: first.token, key: "first" });
  expect(again.world).toEqual(first.world);
  expect(await hand(again.token)).toEqual(one.cards);
  await act(again.token, { kind: "game-give-up", gameId: one.gameId });
  const two = await deal(again.token);
  expect(two.cards).not.toEqual(one.cards);
  const second = await ask("start_world", { key: "second" });
  const { gameId, cards } = await deal(second.token);
  expect(cards).not.toEqual(one.cards);
  expect(cards).not.toEqual(two.cards);
  const { birth, seedResources } = await new PostgreSqlWorldProvisioningStore(
    fixture!.runtime,
  ).readBirth({
    authorization: {
      tenantId: decodeOpaqueId(world.scope.tenantId, "TenantId"),
      principalId: decodeOpaqueId(world.owner.principalId, "PrincipalId"),
      privacyCeiling: decodePrivacyCeiling({
        version: 1,
        allowedCategories: [...PRIVACY_CATEGORIES],
      }),
    },
    worldId: second.world.worldId,
    timelineId: second.world.timelineId,
  });
  expect(reconstructSeedProjectionHash(birth, seedResources, decodeResource)).toBe(
    birth.seedProjectionHash,
  );
  expect(
    shuffleNamedRandomStream(
      restoreNamedRandomState(birthRandomState(birth)),
      "weather",
      ids,
    ).order.slice(0, 3),
  ).toEqual(cards);
  const other = await ask("enter_world", { invitation: second.invitation });
  const token = second.token;
  await act(token, { kind: "game-invite", gameId, personaId: other.personaId });
  await act(other.token, { kind: "game-join", gameId });
  expect((await ask("play_recap", { token })).may.inputs).not.toContainEqual({
    kind: "try",
    gameId,
  });
  const score = async (token: string) => (await ask("play_why", { token, gameId })).score;
  expect(
    (await ask("shared_try", { token, gameId, result: "good", act: "pickup", thingId })).outcome,
  ).toMatchObject({ status: "refused", code: "policy-denied" });
  expect(await score(token)).toMatchObject({ yours: 0, shared: 0 });
  await act(other.token, { kind: "carry", act: "pickup", thingId });
  await act(other.token, { kind: "carry", act: "drop", thingId });
  await act(token, { kind: "carry", act: "pickup", thingId });
  expect(await score(other.token)).toMatchObject({ yours: 1, shared: 1 });
  expect(await score(token)).toMatchObject({ yours: 0, shared: 1 });
});
