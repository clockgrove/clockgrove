// test-tier: 1
// test-seconds: 12
// test-claim: World time warns a visitor privately and only their confirmation causes a visible, reversible setback.
// test-reason: Play time, guest history, consent and undo share the served PostgreSQL journal.
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { undoing } from "./private-world-undo-fixture.js";
import { truthOf } from "./world-fixture.js";

it("warns of danger through play and undoes the confirmed fall alone and with friends", {
  timeout: 60000,
}, async ({ onTestFinished }) => {
  const hall = "beacon.hall",
    gallery = "beacon.gallery",
    hammer = "beacon.hammer";
  const warnings = [
    { afterMs: 60000, text: "Your eyes sting." },
    { afterMs: 120000, text: "Get out of the smoke!" },
  ];
  const { world, fixture, call } = await (await guestWorlds(onTestFinished))(
    "danger",
    true,
    undefined,
    {
      time: "play",
      facts: [{ subject: "beacon.hall", fact: "sky", value: "covered" }],
      policy: ({ entities, spaces }) => ({
        spaces: spaces.map((room) => (room.id === gallery ? { ...room, dark: true } : room)),
        // Finish care before the first point of passive healing.
        actLengths: { care: 1 },
        carrying: true,
        harm: true,
        entities: entities.map((item) =>
          item.id === hammer ? { ...item, light: { flame: true, heat: true } } : item,
        ),
        playerNeeds: {
          dangers: [
            {
              spaceId: hall,
              warnings: [{ afterMs: 0, text: "Smoke drifts in." }, ...warnings],
              fatalAfterMs: 180000,
            },
          ],
          setback: { wakeSpaceId: gallery, healthCost: 1700, drop: [hammer], extinguish: true },
        },
      }),
    },
  );
  const sql = truthOf(fixture as never);
  const { start, command, undo, look } = undoing(world, call, sql);
  const mine = await start();
  const { scope, token } = mine;
  const rows = async () => {
    const row = async (where: string) =>
      decodeCanonicalNode(
        JSON.parse(
          await sql(
            `SELECT value FROM clockgrove.partition_state_rows WHERE timeline_id='${scope.timelineId}' AND ${where}`,
          ),
        ),
      );
    return {
      body: await row(`collection='visitor' AND row_key::jsonb->>2='${mine.personaId}'`),
      hammer: await row(`collection='thing' AND row_key='${hammer}'`),
    };
  };
  const action = { kind: "fatal", agree: ["harm", "fatal"] };
  const ask = () => command(scope, mine, "visitor.care", { action }, "confirmation-required");
  const confirm = (confirmCommandId: string) =>
    command(scope, mine, "visitor.care", { action, confirmCommandId });
  await command(scope, mine, "visitor.care", { action }, "not-fatal");
  expect(
    (await call("shared_carry", { token, act: "pickup", thingId: hammer })).value.outcome.status,
  ).toBe("committed");
  expect(
    (await call("play_act", { token, action: { kind: "light", target: hammer } })).value.outcome
      .status,
  ).toBe("committed");
  let reply = (await call("shared_sleep", { token, minutes: 5, key: "nap" })).value;
  const items = [...reply.items];
  while (reply.outcome.status === "pending") {
    reply = (await call("shared_retry", { token, retry: reply.outcome.retry })).value;
    items.push(...reply.items);
  }
  expect(items.filter((item) => item.category === "danger")).toMatchObject(
    warnings.map(({ text }) => ({ text, private: true })),
  );
  const before = await rows();
  expect(before).toMatchObject({
    body: { spaceId: hall, needs: { health: 0, exposureMs: 180000 } },
    hammer: { burning: true, heldBy: { personaId: mine.personaId } },
  });
  const stale = await ask();
  expect(
    await sql(
      `SELECT result#>>'{value,refusal,reason}' FROM clockgrove.command_receipts WHERE command_id='${stale}'`,
    ),
  ).toBe(
    "Smoke drifts in. Your eyes sting. Get out of the smoke! You will die and wake with 8300 health. You will leave Hammer in Lighthouse hall and keep the rest. Your lights will go out. No saved points will be erased. Take the fatal step?",
  );
  expect(await rows()).toEqual(before);
  await confirm(stale);
  expect(await look(mine)).toMatchObject({ moves: 1, light: "dark", place: { id: gallery } });
  const recovered = await rows();
  expect(recovered).toMatchObject({
    body: {
      spaceId: gallery,
      needs: { health: 8300 },
      places: [
        { spaceId: hall, name: "Lighthouse hall", light: "ambient" },
        { spaceId: gallery, name: "Darkness", light: "dark" },
      ],
    },
    hammer: { spaceId: hall },
  });
  expect(recovered.hammer).not.toHaveProperty("heldBy");
  expect(recovered.hammer).not.toHaveProperty("burning");
  expect(recovered.body).not.toHaveProperty("needs.exposureMs");
  expect(await undo(mine)).toMatchObject({ undone: { acts: 1 } });
  expect(await rows()).toEqual(before);
  expect(await look(mine)).toMatchObject({ moves: 0, place: { id: hall } });
  const friend = (await call("enter_world", { invitation: mine.invitation })).value;
  expect(friend.items).toContainEqual(
    expect.objectContaining({ category: "danger", private: true, text: "Smoke drifts in." }),
  );
  await command(scope, mine, "visitor.care", { action, confirmCommandId: stale }, "invalid-input");
  const personal = await ask();
  await command(scope, friend, "visitor.care", { action, confirmCommandId: personal }, "not-fatal");
  await confirm(personal);
  const seen = await look(friend);
  expect(seen.items).toContainEqual(
    expect.objectContaining({ category: "fall", personId: mine.personaId, placeId: hall }),
  );
  expect(JSON.stringify(seen.items)).not.toMatch(/sting|smoke|8300|beacon\.gallery/i);
  expect((await look(mine)).place.id).toBe(gallery);
  expect(await undo(mine)).toMatchObject({ undone: { acts: 1 } });
  expect(await rows()).toEqual(before);
});
