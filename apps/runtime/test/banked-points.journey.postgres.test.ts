// test-tier: 1
// test-seconds: 12
// test-claim: Only the first finder earns the group point and only the depositor earns the permanent bank point.
// test-reason: Two guests play through the Worker and read scores after the journaled ending.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("credits the first finder and the depositor and seals the bank after play", async ({
  onTestFinished,
}) => {
  const objectId = "beacon.hammer";
  const containerId = "beacon.chest";
  const toolId = "beacon.axe-01";
  const { call } = await (await guestWorlds(onTestFinished))("bank", true, undefined, {
    time: "play",
    facts: [
      { subject: toolId, fact: "mass", value: 1000 },
      { subject: toolId, fact: "material", value: "iron" },
      { subject: containerId, fact: "mass", value: 5000 },
      { subject: containerId, fact: "material", value: "glass" },
    ],
    policy: {
      games: [
        {
          id: "bank",
          name: "Bank",
          about: "Store the hammer.",
          start: { on: "world" },
          players: { min: 2, max: 2 },
          score: {
            name: "Tools",
            shared: true,
            points: [
              { id: "found", worth: 2, group: true, when: { is: "player-holds", thing: objectId } },
              {
                id: "stored",
                worth: 3,
                bank: true,
                when: { is: "thing-inside", thing: objectId, container: containerId },
              },
            ],
          },
          endings: [
            {
              id: "done",
              name: "Done",
              how: "Store the hammer.",
              says: "Safe.",
              when: { is: "earned", point: "stored" },
              result: "win",
            },
          ],
        },
      ],
    },
  });
  const ask = async (tool: string, args: Record<string, unknown>) => {
    const result = await call(tool, args);
    expect(result.error, result.text).toBe(false);
    return result.value;
  };
  const { token: finder, invitation } = await ask("start_world", { entry: "invited" });
  const token = (await ask("enter_world", { invitation })).token;
  const { id: gameId, endsWhen, game } = (await ask("play_games", { token })).playing[0];
  expect(game.about).toBe("Store the hammer.");
  expect(endsWhen[0]).toMatchObject({ name: "Done", how: "Store the hammer." });
  expect(endsWhen[0].when).toEqual({ is: "earned" });
  const score = async (token: string) => (await ask("play_why", { token, gameId })).score;
  const act = async (token: string, action: object) =>
    (await ask("play_act", { token, action })).outcome;
  const carry = async (by: string, actName: string) => {
    expect(await act(by, { kind: "carry", act: actName, thingId: objectId })).toMatchObject({
      status: "committed",
    });
  };
  await carry(finder, "pickup");
  expect(await score(finder)).toMatchObject({ yours: 2, shared: 2 });
  await carry(finder, "drop");
  await carry(token, "pickup");
  expect(await score(token)).toMatchObject({ yours: 0, shared: 2 });
  expect(await act(token, { kind: "put", objectId, containerId })).toMatchObject({
    status: "committed",
  });
  expect((await ask("play_games", { token })).playing).toEqual([]);
  const earned = await score(token);
  expect(JSON.stringify([endsWhen, earned])).not.toMatch(
    /"stored"|"found"|beacon\.|thing-inside|player-holds/,
  );
  expect(earned).toMatchObject({
    yours: 3,
    shared: 5,
    changes: [{ worth: 3, says: "Tools" }],
  });
  expect(await score(finder)).toMatchObject({ yours: 2, shared: 5 });
  expect(await act(token, { kind: "carry", act: "pickup", thingId: toolId })).toMatchObject({
    status: "committed",
  });
  const hit = { kind: "hit", toolId, targetId: containerId };
  const blow = await act(token, hit);
  expect(blow.confirm ? await act(token, { ...hit, confirm: blow.confirm }) : blow).toMatchObject({
    status: "refused",
    code: "inaccessible",
    reason: expect.stringMatching(/^That deposit is permanent\.(?: |$)/u),
  });
  for (const by of [finder, token])
    expect(await act(by, { kind: "take-out", objectId, containerId })).toMatchObject({
      status: "refused",
      code: "inaccessible",
      reason: expect.stringMatching(/^That deposit is permanent\.(?: |$)/u),
    });
});
