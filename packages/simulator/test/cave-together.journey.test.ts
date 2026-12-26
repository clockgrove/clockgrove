import { decodeOpaqueId } from "@clockgrove/contracts";
import type { LiveDecisionPoint } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { type CharacterContext, createPrivateGameWorld } from "../src/index.js";
import { engineFixture } from "./engine-fixture.js";

it("asks a character by the acting visitor's name with only what it perceived, and lets its place hear it", async () => {
  const { definition } = await engineFixture();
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

it("lets whoever stays call back what a leaver held, and a pack character tell visitors apart", async () => {
  const { definition } = await engineFixture();
  const guide = {
    id: "cave.guide",
    placeId: "cave.hut",
    persona: "A guide.",
    speech: "Short.",
    unavailable: "The guide nods.",
  };
  const { state, policy } = definition;
  const hermit = state.entities.find(({ objectId }) => objectId === "cave.hermit")!;
  const together = {
    state: {
      ...state,
      entities: [
        ...state.entities,
        {
          ...hermit,
          objectId: decodeOpaqueId(guide.id, "ObjectId"),
          spaceId: decodeOpaqueId(guide.placeId, "SpaceId"),
        },
      ],
    },
    policy: {
      ...policy,
      entities: [...policy.entities, { id: guide.id, name: "guide", description: "A guide." }],
      game: { ...policy.game, characters: [guide], visitors: { maximum: 3 } },
    },
  };
  const guests = ["guest-ada", "guest-bo", "guest-cy"];
  const issuer = { issue: () => ({ gameId: "game-left", guestId: guests.shift()! }) };
  const world = createPrivateGameWorld(together, issuer);
  const ada = world.start(issuer, { name: "Ada" });
  const bo = world.join(issuer, ada, { name: "Bo" });
  const cy = world.join(issuer, ada, {});
  if (!bo.ok || !cy.ok) throw new Error("Expected two more seats");
  const key = decodeOpaqueId("cave.key", "ObjectId");
  const go = { kind: "move", exit: "mouth" } as const;
  const talk = { kind: "talk", characterId: guide.id } as const;

  // Bo talks to the guide, carries the only key through the way it guards and leaves with it.
  for (const action of [talk, { kind: "pickup", objectId: key } as const, go])
    expect(bo.session.act(action).refusal).toBeUndefined();
  expect(cy.session.perceptions().map(({ perception }) => perception)).toContainEqual({
    kind: "speech",
    speaker: { id: guide.id, name: "guide", kind: "inhabitant" },
    text: guide.unavailable,
  });
  expect(bo.session.leave().refusal).toBeUndefined();
  expect(ada.act(go).refusal?.code).toBe("entry-denied");
  expect(ada.act({ kind: "recall", objectId: key }).refusal).toBeUndefined();
  expect(ada.act({ kind: "recall", objectId: key }).refusal?.code).toBe("unknown-target");
  expect(ada.act({ kind: "pickup", objectId: key }).refusal).toBeUndefined();
  expect(ada.act(go).refusal).toBeUndefined();

  // The guide still tells Bo, who left, from Ada.
  const asked = cy.session.characterTalk(talk);
  if (!asked.ok) throw new Error(asked.refusal.reason);
  expect(asked.request.visitors).toEqual(['"Ada"', '"Bo"', '"Visitor 3"']);
  expect(asked.request.memories).toEqual([
    '"Bo" spoke to me.',
    "I answered: «The guide nods.»",
    'I saw "Bo" take the key.',
    'I saw "Bo" leave, going mouth.',
    'I saw "Ada" call back the key.',
    'I saw "Ada" take the key.',
    'I saw "Ada" leave, going mouth.',
  ]);
  expect(world.resume(issuer, ada.snapshot().journal).snapshot()).toEqual(ada.snapshot());
});

it("keeps the tinker from trading away the only key a leaver left on his round", async () => {
  const { definition } = await engineFixture();
  const { policy } = definition;
  const { cave } = policy.game!;
  const together = {
    ...definition,
    policy: {
      ...policy,
      game: {
        ...policy.game,
        cave: {
          ...cave!,
          items: cave!.items.map((item) =>
            item.id === "cave.key"
              ? { ...item, sound: "ring" as const }
              : { id: item.id, weight: 1 },
          ),
        },
        visitors: { maximum: 2 },
      },
    },
  };
  const guests = ["guest-ada", "guest-bo"];
  const issuer = { issue: () => ({ gameId: "game-key", guestId: guests.shift()! }) };
  const world = createPrivateGameWorld(together, issuer);
  const ada = world.start(issuer, { name: "Ada" });
  const bo = world.join(issuer, ada, { name: "Bo" });
  if (!bo.ok) throw new Error("Expected a second seat");
  const key = decodeOpaqueId("cave.key", "ObjectId");
  const stone = decodeOpaqueId("cave.stone", "ObjectId");

  // Bo leaves the ringing key at the mouth, where the tinker passes; only it opens the way there.
  expect(bo.session.act({ kind: "pickup", objectId: key }).refusal).toBeUndefined();
  expect(bo.session.act({ kind: "move", exit: "mouth" }).refusal).toBeUndefined();
  expect(bo.session.leave().refusal).toBeUndefined();
  for (let turn = 0; turn < 4; turn++) ada.act({ kind: "wait" });
  for (const action of [
    { kind: "recall", objectId: key },
    { kind: "pickup", objectId: key },
    { kind: "move", exit: "mouth" },
    { kind: "pickup", objectId: stone },
    { kind: "move", exit: "hut" },
    { kind: "deposit", objectId: stone },
  ] as const)
    expect(ada.act(action).refusal).toBeUndefined();
  expect(ada.read().outcome).toBe("won");
});
