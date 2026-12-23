import { decodeOpaqueId } from "@clockgrove/contracts";
import type { LiveDecisionPoint } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { type CharacterContext, createPrivateGameWorld } from "../src/index.js";
import { caveFixture } from "./cave-fixture.js";

it("asks a character by the acting visitor's name with only what it perceived, and lets its place hear it", async () => {
  const { definition } = await caveFixture();
  const together = {
    ...definition,
    policy: {
      ...definition.policy,
      game: { ...definition.policy.game, visitors: { maximum: 3 } },
    },
  };
  const guests = ["guest-ada", "guest-bo", "guest-cy"];
  const issuer = { issue: () => ({ gameId: "game-together", guestId: guests.shift()! }) };
  const world = createPrivateGameWorld(together, issuer);
  const ada = world.start(issuer, { name: "Ada" });
  const bo = world.join(issuer, ada, { name: "Bo" });
  const cy = world.join(issuer, ada, {});
  if (!bo.ok || !cy.ok) throw new Error("Expected two more seats");
  expect(world.join(issuer, ada).ok).toBe(false);

  // Bo takes the key in the hermit's hut and goes; Ada stays to talk, Cy stays to listen.
  expect(
    bo.session.act({ kind: "pickup", objectId: decodeOpaqueId("cave.key", "ObjectId") }).refusal,
  ).toBeUndefined();
  expect(bo.session.act({ kind: "move", exit: "mouth" }).refusal).toBeUndefined();
  expect(ada.read().people.map(({ name, kind }) => ({ name, kind }))).toEqual([
    { name: "hermit", kind: "inhabitant" },
    { name: "Visitor 3", kind: "visitor" },
  ]);

  const asked: { point: LiveDecisionPoint; context: CharacterContext }[] = [];
  const talk = { kind: "talk", characterId: "cave.hermit" } as const;
  const decisions = await ada.decide!(talk, async (point, context) => {
    asked.push({ point, context });
    return "trust";
  });
  expect(asked).toEqual([
    {
      point: expect.objectContaining({
        pointId: "hermit.trust",
        options: [
          { key: "trust", description: "Trust Ada. The fork is missing." },
          { key: "doubt", description: "Decline to confide in Ada." },
        ],
      }),
      context: { visitor: "Ada", perceived: ["Bo took the key.", "Bo left."] },
    },
  ]);
  expect(JSON.stringify(asked)).not.toMatch(/guest-/u);

  const answer = ada.act(talk, decisions);
  const hermit = answer.speech?.[0];
  expect(hermit?.speaker.name).toBe("hermit");
  // Everyone in the hermit's place hears it; Bo, gone to the mouth, does not.
  expect(cy.session.perceptions().map(({ perception }) => perception)).toContainEqual({
    kind: "speech",
    speaker: hermit!.speaker,
    text: hermit!.text,
  });
  expect(bo.session.perceptions().filter(({ perception }) => perception.kind === "speech")).toEqual(
    [],
  );
  expect(world.resume(issuer, ada.snapshot().journal).visitor("guest-cy")?.perceptions()).toEqual(
    cy.session.perceptions(),
  );
});
