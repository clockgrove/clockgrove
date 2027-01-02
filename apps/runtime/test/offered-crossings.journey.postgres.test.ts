// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 14
// test-claim: A look offers only crossings whose help, opening, possession and flame conditions hold.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("offers a crossing to the player who meets its conditions", async ({ onTestFinished }) => {
  const hammer = "beacon.hammer";
  const to = "beacon.gallery";
  const { call } = await (await guestWorlds(onTestFinished))("offers", true, undefined, {
    policy: ({ spaces, entities }) => ({
      entities: entities.map((item) =>
        item.id === hammer ? { ...item, light: { flame: true, heat: true } } : item,
      ),
      carrying: true,
      spaces: spaces.map((room) =>
        room.id !== "beacon.hall"
          ? room
          : {
              ...room,
              exits: [
                { name: "wall", to, way: { high: true } },
                { name: "rope", to, way: { steady: true } },
                {
                  name: "gate",
                  to,
                  requires: { entityId: hammer, state: "held", reason: "Bring the hammer." },
                },
                {
                  name: "door",
                  to,
                  requires: {
                    entityId: "beacon.chest",
                    state: "opened",
                    reason: "Open the chest.",
                  },
                },
                {
                  name: "tunnel",
                  to,
                  requires: { entityId: hammer, state: "burning", reason: "Carry a flame." },
                },
                { name: "path", to },
              ],
            },
      ),
    }),
  });
  const { token } = (await call("play_join")).value;
  const other = (await call("play_join")).value.token;
  const ways = async (who = token) =>
    (await call("play_look", { token: who })).value.may.act.filter(
      (a: { kind: string }) => a.kind === "go",
    );
  const play = async (action: object) =>
    expect((await call("play_act", { token, action })).value.outcome).toMatchObject({
      status: "committed",
    });
  const path = { kind: "go", exit: "path" };
  const gate = { kind: "go", exit: "gate" };
  expect(await ways()).toEqual([path]);
  await play({ kind: "carry", act: "pickup", thingId: hammer });
  expect(await ways()).toEqual([gate, path]);
  await play({ kind: "light", target: hammer });
  const offered = await ways();
  expect(offered).toEqual([gate, { kind: "go", exit: "tunnel" }, path]);
  expect(await ways(other)).toEqual([path]);
  await play(offered[1]);
});

it("explains living requirements only to the player offered the crossing", async ({
  onTestFinished,
}) => {
  const hammer = "beacon.hammer";
  const { call } = await (await guestWorlds(onTestFinished))("needs", true, undefined, {
    policy: ({ entities }) => ({
      entities: entities.map((item) =>
        item.id === "beacon.desk" ? { ...item, irreversibleUses: ["strike"] } : item,
      ),
      games: [
        {
          id: "climb",
          name: "Climb",
          about: "Go up.",
          players: { min: 1, max: 1 },
          start: { on: "players" },
          needs: [
            {
              when: { kind: "use", use: "strike", targetId: "beacon.desk" },
              tool: hammer,
              refusal: "Grip the hammer.",
            },
            {
              when: { kind: "moved", spaceId: "beacon.gallery" },
              tool: hammer,
              refusal: "Carry the hammer.",
            },
            {
              when: { kind: "moved", spaceId: "beacon.tower" },
              tool: hammer,
              refusal: "Secret upstairs.",
            },
          ],
          endings: [
            {
              id: "top",
              name: "Top",
              how: "Climb.",
              says: "Up.",
              when: { is: "player-in", space: "beacon.tower" },
              result: "win",
            },
          ],
        },
      ],
    }),
  });
  const { token } = (await call("play_join")).value;
  const other = (await call("play_join")).value.token;
  const go = { kind: "go", exit: "north" };
  const play = async (action: object) => (await call("play_act", { token, action })).value.may;
  const missing = await play({ kind: "game-start", game: "climb" });
  const use = { kind: "use", toolId: hammer, targetId: "beacon.desk", use: "strike" };
  expect(missing.needs).toContainEqual({ action: go, reason: "Carry the hammer." });
  expect(missing.needs).toContainEqual({ action: use, reason: "Grip the hammer." });
  expect(JSON.stringify(missing)).not.toContain("Secret upstairs.");
  expect(missing.act).not.toContainEqual(use);
  expect(missing.act).not.toContainEqual(go);
  expect((await call("play_look", { token: other })).value.may.needs).toBeUndefined();
  const ready = await play({ kind: "carry", act: "pickup", thingId: hammer });
  expect(ready.needs).toBeUndefined();
  expect(ready.act).toContainEqual(go);
  expect(ready.act).toContainEqual(use);
});
