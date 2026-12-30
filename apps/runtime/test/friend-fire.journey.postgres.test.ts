// test-tier: 1
// test-seconds: 8.1
// test-claim: Names the visitor or keeper who lights or puts out a flame
// test-reason: The served guest tools resolve each witness against PostgreSQL history.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("Names the visitor or keeper who lights or puts out a flame", { timeout: 60000 }, async ({
  onTestFinished,
}) => {
  const hammer = "visitor-object-5";
  const { call } = await (await guestWorlds(onTestFinished))("fire", true, undefined, {
    policy: ({ entities }) => ({
      fire: true,
      actLengths: { pickup: 0, hold: 0, pour: 0, light: 0, extinguish: 0 },
      entities: entities.map((item) =>
        item.id === "beacon.hammer"
          ? { ...item, discoverBy: "touch", light: { flame: true, heat: true } }
          : item.id === "beacon.master"
            ? { ...item, manner: { heeds: ["light", "extinguish"] } }
            : item,
      ),
    }),
    elementClasses: [{ material: "oak", status: "confirmed", class: "wood" }],
    facts: [
      { subject: "beacon.axe-01", fact: "amount", value: 1 },
      { subject: "beacon.axe-01", fact: "capacity", value: 1 },
      { subject: "beacon.axe-01", fact: "holds", value: "water" },
      { subject: "beacon.desk", fact: "material", value: "oak" },
    ],
  });
  const a = (await call("shared_join")).value,
    b = (await call("shared_join")).value;
  const name = (p: typeof a) => "Guest " + p.personaId.slice(14, 20);
  const who = name(a);
  const act = async (action: object, p = a) => {
    const out = (await call("play_act", { token: p.token, action })).value.outcome;
    expect(out, JSON.stringify([action, out?.reason])).toMatchObject({ status: "committed" });
  };
  const seen = async () => (await call("shared_look", { token: b.token })).value.perceived;
  await act({ kind: "touch" });
  await act({ kind: "touch" }, b);
  for (const verb of ["light", "extinguish"]) {
    const asked = await call("shared_ask", {
      token: a.token,
      characterId: "beacon.master",
      act: verb,
      thingId: hammer,
    });
    expect(asked.value.outcome, asked.value.outcome?.reason).toMatchObject({ status: "committed" });
  }
  expect(await seen()).toEqual(["Keeper lights Hammer.", "Keeper puts out Hammer."]);
  await act({ kind: "carry", act: "pickup", thingId: hammer });
  await act({ kind: "light", target: hammer });
  const targetId = "beacon.desk",
    objectId = "beacon.axe-01";
  const action = { kind: "hold", objectId: hammer, targetId };
  const { outcome } = (await call("play_act", { token: a.token, action })).value;
  expect(outcome).toMatchObject({ status: "refused", code: "confirmation-required" });
  await act({ ...action, confirm: outcome.confirm });
  await act({ kind: "carry", act: "pickup", thingId: objectId });
  await act({ kind: "pour", objectId, into: targetId });
  await act({ kind: "extinguish", target: hammer });
  expect(await seen()).toEqual(
    expect.arrayContaining([
      `${who} lights Hammer.`,
      `${who} lights Desk.`,
      `${who} puts out Desk.`,
      `${who} puts out Hammer.`,
    ]),
  );
});
