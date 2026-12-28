// test-tier: 1
// test-seconds: 18
// test-claim: Guests and members find both worlds with perceived company and visits including quiet page reads.
// test-reason: Exercises the signed-in and guest MCP connections against real admissions and feed cursors.
import { expect, it, onTestFinished } from "vitest";
import { member } from "./account-tools.js";
import { guestWorlds } from "./guest-shared-world.js";

it("lists the joined town and private world with each player's company and visits", async () => {
  const { world, call } = await (await guestWorlds(onTestFinished))("visits", true, undefined, {
    time: "play",
    policy: { notebook: true },
    modelsOff: true,
  });
  const account = await member(world.origin, world.player.credential);
  const guest = async (name: string, args = {}) => (await call(name, args)).value;
  const ada = await account("play_join", { name: "Ada" });
  const ben = await guest("play_join", { name: "Ben" });
  const home = await guest("play_start", { token: ben.token, name: "Ben", time: "play" });
  const friend = await account("play_join", { invitation: home.invitation, name: "Ada" });
  for (const [play, token, other, keeper] of [
    [guest, home.token, "Ada", true],
    [account, friend.token, "Ben", false],
  ] as const) {
    const { worlds } = await play("play_worlds", { token });
    expect(worlds).toMatchObject([
      { worldId: home.world.worldId, keeper, people: [other] },
      { worldId: world.scope.worldId, keeper: false, people: [other] },
    ]);
    for (const row of worlds) expect(new Date(row.lastVisit).toISOString()).toBe(row.lastVisit);
    expect(worlds[0].lastVisit > worlds[1].lastVisit).toBe(true);
    expect((await play("play_join", { token, worldName: worlds[1].name })).look.place.id).toBe(
      "beacon.hall",
    );
  }
  expect(ada.personaId).toBeTruthy();
  for (const token of [ben.token, home.token]) {
    const act = async (action: object) => guest("play_act", { token, action });
    expect((await act({ kind: "go", exit: "north" })).look.residents).toMatchObject([
      { name: "Pilot", id: "beacon.pilot" },
    ]);
    const latest = async () => (await guest("play_worlds", { token })).worlds[0];
    const before = await latest();
    expect(before).toMatchObject({
      worldId: token === ben.token ? world.scope.worldId : home.world.worldId,
      people: ["Pilot"],
    });
    expect(await latest()).toEqual(before);
    expect((await guest("play_recap", { token })).look.place.id).toBe("beacon.gallery");
    const recap = await latest();
    expect(recap.lastVisit > before.lastVisit).toBe(true);
    expect((await guest("play_notebook", { token })).entries).toBeDefined();
    expect((await latest()).lastVisit > recap.lastVisit).toBe(true);
  }
});
