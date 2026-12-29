// test-tier: 1
// test-seconds: 12
// test-claim: Cover prevents examination by both remembered player name and persona id.
// test-reason: Guest tools must resolve both addresses against the committed hide in the living world.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("screens a known player from examination by name and id", async ({ onTestFinished }) => {
  const desk = "beacon.desk";
  const { call } = await (await guestWorlds(onTestFinished))("cover", true, undefined, {
    time: "play",
    policy: ({ entities }) => ({
      carrying: true,
      entities: entities.map((e) => (e.id === desk ? { ...e, cover: "behind" } : e)),
    }),
    facts: [{ subject: "visitor", fact: "height", value: "tall" }],
  });
  const { token, invitation } = (await call("start_world", { entry: "invited" })).value;
  const other = (await call("enter_world", { invitation })).value;
  const [known] = (await call("shared_look", { token })).value.people;
  expect(known.id).toBe(other.personaId);
  expect(known.name).toBeTruthy();
  const examine = async (target: string) =>
    (await call("shared_examine", { token, target })).value.outcome;
  expect((await examine(known.id)).examined.facts).toContainEqual({
    fact: "height",
    value: "tall",
    senses: ["sight"],
    words: "They are tall.",
  });
  const hide = await call("play_act", {
    token: other.token,
    action: { kind: "hide", target: desk },
  });
  expect(hide.value.outcome.status).toBe("committed");
  for (const target of [known.name, known.id]) {
    expect(await examine(target)).toMatchObject({ status: "refused", code: "unknown-target" });
  }
});
