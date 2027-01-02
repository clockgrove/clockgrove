// test-tier: 1
// test-seconds: 6.1
// test-claim: Typed following requires a nearby player, moves with them and stops without cancelling unrelated orders.
// test-reason: Uses guest tools, a Worker and PostgreSQL to check private standing acts and movement.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("follows a player by name and stops only following", async ({ onTestFinished }) => {
  const { call } = await (await guestWorlds(onTestFinished))("follow-words", true, undefined, {
    modelsOff: true,
    policy: ({ entities }) => ({
      entities: entities.map((item) =>
        item.id === "beacon.master" ? { ...item, name: "Mira" } : item,
      ),
    }),
  });
  const { token, may } = (await call("play_join", { name: "Bo" })).value;
  const look = async () => (await call("play_look", { token })).value;
  const type = async (words: string) => (await call("play_act", { token, words })).value;
  const follow = { kind: "stand", instruction: expect.objectContaining({ kind: "follow" }) };
  const unavailable = {
    status: "refused",
    code: "no-effect",
    reason: "You can only follow another player who is here.",
  };
  const notFollowing = {
    status: "refused",
    code: "no-effect",
    reason: "You are not following anyone.",
  };
  expect(may.act).not.toContainEqual(follow);
  expect((await type("stop following")).outcome).toMatchObject(notFollowing);
  const ada = (await call("play_join", { name: "Ada" })).value;
  const instruction = { kind: "follow", personaId: ada.personaId };
  expect((await look()).may.act).toContainEqual({ kind: "stand", instruction });
  expect((await type("follow Mira")).outcome).toMatchObject(unavailable);
  const started = await type("follow Ada");
  expect(started.outcome).toMatchObject({ status: "committed" });
  expect(started.look.standing).toEqual({ private: true, instruction });
  const walk = async (exit: string) => {
    const { value } = await call("go", { token: ada.token, exit });
    expect(value.outcome.status).toBe("committed");
  };
  await walk("north");
  expect((await look()).look.place.id).toBe("beacon.gallery");
  const stopped = await type("stop following");
  expect(stopped.outcome.status).toBe("committed");
  expect(stopped.look.standing).toEqual({ private: true, ended: "You stopped." });
  await walk("south");
  const alone = await look();
  expect(alone.look.place.id).toBe("beacon.gallery");
  expect(alone.may.act).not.toContainEqual(follow);
  expect((await type("follow Ada")).outcome).toMatchObject(unavailable);
  const wait = { kind: "wait", perception: "arrival" };
  expect((await call("stand", { token, instruction: wait })).value.outcome.status).toBe(
    "committed",
  );
  expect((await type("stop following")).outcome).toMatchObject(notFollowing);
  expect((await look()).look.standing).toEqual({ private: true, instruction: wait });
});
