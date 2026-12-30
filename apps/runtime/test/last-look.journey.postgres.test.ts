// test-tier: 1
// test-seconds: 18
// test-claim: Players revisit only their own perceived scene before discovery, step out or departure, until removal.
// test-reason: Exercises MCP player identity, real journal replay and revocation on served PostgreSQL worlds.
import { expect, it } from "vitest";
import { LivingWorldClient } from "../../../packages/client/src/index.js";
import { guestWorlds, narrator, scratch } from "./guest-shared-world.js";

it("remembers the room before leaving and the names known at a recap event", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { call, client } = await start("past", true, undefined, {
    time: "either",
    policy: ({ entities }) => ({
      steppedOutBody: "out",
      entities: entities.map((item) =>
        item.id === "beacon.axe-01" ? { ...item, discoverBy: "touch" } : item,
      ),
    }),
  });
  async function play(name: string, args: Record<string, unknown> = {}) {
    const answer = await call(name, args);
    expect(answer.error, answer.text).toBe(false);
    return answer.value;
  }
  const host = await play("play_start", { name: "Ada", time: "play" });
  const { token, personaId } = await play("play_join", { invitation: host.invitation });
  const say = (text: string) =>
    play("play_act", { token: host.token, action: { kind: "say", text } });
  await say("Before");
  await play("play_look", { token });
  const { latest } = await play("play_recap", { token });
  const at = latest.at(-1).eventIds[0];
  const recall = (at: string) => play("play_recap", { token, at });
  expect((await play("play_act", { token, action: { kind: "touch" } })).outcome.status).toBe(
    "committed",
  );
  expect((await play("shared_attempt", { token, text: scratch })).outcome.status).toBe("committed");
  const live = (await play("play_look", { token })).look;
  await say("After");
  const earlier = await recall(at);
  expect(earlier.look.speech.map((line: { text: string }) => line.text)).toEqual(["Before"]);
  expect(earlier.look.things).toContainEqual(
    expect.objectContaining({ name: "Desk", description: "A chart desk bolted to the floor." }),
  );
  expect(JSON.stringify(earlier)).not.toContain("Axe");
  expect(JSON.stringify(earlier)).not.toContain("mark.");
  expect((await call("play_recap", { token: host.token, at })).error).toBe(true);
  expect((await play("play_leave", { token })).outcome.status).toBe("committed");
  await say("Too late");
  const taken = await play("play_act", {
    token: host.token,
    action: { kind: "carry", act: "pickup", thingId: "beacon.hammer" },
  });
  expect(taken.outcome.status).toBe("committed");
  const past = await recall("last");
  const sdk = new LivingWorldClient(client);
  expect(await sdk.recap(token, { at: "last" })).toMatchObject({ ok: true, value: past });
  expect(Object.keys(past).sort()).toEqual(["games", "historical", "latest", "look"]);
  expect(past.look.things).toMatchObject(live.things);
  expect(past.look).toMatchObject({
    narrator,
    place: { id: "beacon.hall" },
    people: [{ id: host.personaId, name: "Ada" }],
    things: expect.arrayContaining([
      expect.objectContaining({ name: "Axe" }),
      expect.objectContaining({ name: "Hammer" }),
      expect.objectContaining({
        id: "beacon.desk",
        description: "A chart desk bolted to the floor. It bears a light mark.",
      }),
    ]),
    speech: [{ text: "Before" }, { text: "After" }],
  });
  expect(past.look).not.toHaveProperty("actions");
  expect(
    (await call("play_act", { token, at: "last", action: { kind: "move", exit: "north" } })).error,
  ).toBe(true);
  expect(await recall(at)).toEqual(earlier);
  expect(await recall("last")).toEqual(past);
  await play("play_join", { token });
  await play("play_remove", { token: host.token, personId: personaId });
  for (const point of ["last", at])
    expect((await call("play_recap", { token, at: point })).value.error).toBe("player-removed");
});

it("stops at a temporary departure in a town", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("town", true, undefined, {
    time: "play",
    policy: { steppedOutBody: "out" },
  });
  const { token } = (await call("play_join")).value;
  const other = (await call("play_join")).value;
  expect((await call("play_leave", { token, stepOut: true })).value.outcome.status).toBe(
    "committed",
  );
  expect((await call("play_leave", { token: other.token })).value.outcome.status).toBe("committed");
  const result = await call("play_recap", { token, at: "last" });
  expect(result.value, result.text).toMatchObject({
    historical: true,
    look: { place: { id: "beacon.hall" }, people: [{ id: other.personaId }] },
  });
  expect(result.value).not.toHaveProperty("may");
});
