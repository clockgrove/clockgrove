// test-tier: 0
// test-seconds: 0.2
// test-claim: A living look and the desk share only perceived placements, light and contact.
import "../src/world-commands.js";
import { emptyVisitorSenses, lookAsVisitor } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  decodePrivateGameAnswer,
  decodeWorldLook,
  worldTurnRecord,
} from "../../../packages/client/src/index.js";
import { altText } from "../../media-factory/src/picture/alt.js";
import { buildView } from "../../media-factory/src/picture/view.js";
import { readTurn } from "../../media-factory/src/radio/turn.js";
import { screenedHint } from "../src/living-hints.js";
import { carryingLookFamily } from "../src/visitor-looks/families/carrying.js";
import { commonsLookFamily } from "../src/visitor-looks/families/commons.js";
import { elementsLookFamily } from "../src/visitor-looks/families/elements.js";
import { sensingLookFamily } from "../src/visitor-looks/families/sensing.js";
import type { Look, SightedRead } from "../src/visitor-looks/family.js";
import { readVisitorTurn } from "../src/visitor-turn.js";

const label = (id: string) => ({ id, name: id, description: id });
const thing = (objectId: string, containerId?: string, kind = "open") => ({
  objectId,
  spaceId: "hall",
  archetypeId: kind + "@1",
  ...(containerId && { containment: { containerId } }),
});
async function visitorRead({
  dark = false,
  built = false,
  blind = false,
  touch = true,
  lit = false,
  lampInHand = false,
  mass = 12000,
  hidden = false,
  found = false,
  shown = false,
  brought = false,
  carry = true,
} = {}) {
  const entities = [
    thing("stone", "shelf"),
    thing("shelf"),
    thing("box", undefined, "closed"),
    thing("lamp"),
    thing("rag"),
    thing("secret", "shelf"),
    thing("coal", "secret"),
    thing("other"),
    ...(hidden ? [thing("treasure", "box"), thing("nested", "treasure")] : []),
  ];
  const visitor = {
    worldId: "world",
    personaId: "ada",
    worldMembershipId: "member",
    principalId: "owner",
  };
  const heat = { heat: "hot", wetness: "soaked", holds: "oil", amount: 3 };
  const state = {
    simulationTime: 0n,
    entities,
    ...(built && {
      commons: { objects: [{ spaceId: "hall", objectId: "pot", name: "pot", description: "pot" }] },
    }),
    visitors: [{ ...visitor, spaceId: "hall", needs: { wetness: 5000, worn: [] } }],
    elements: { things: { rag: heat, stone: heat, other: heat, treasure: heat }, water: [] },
  };
  const policy = {
    entrySpaceId: "hall",
    commons: built,
    spaces: [
      {
        ...label("hall"),
        dark,
        exits: built
          ? [
              { name: "back", to: "yard" },
              { name: "arch", to: "yard", lit: true },
              { name: "secret", to: "vault" },
            ]
          : [],
      },
      { ...label("yard"), exits: [] },
      { ...label("vault"), exits: [] },
    ],
    entities: entities.map(({ objectId: id }) => ({
      ...label(id),
      ...(id === "lamp" && { light: { flame: true, heat: true } }),
      ...(brought && id === "stone" && { media: { mediaId: "photo" } }),
      ...(id === "secret" && { discoverBy: "listen" }),
    })),
    bodySenses: [...(blind ? [] : ["sight"]), ...(touch ? ["touch"] : [])],
    mobility: {
      archetypes: [
        { id: "open", container: { open: true } },
        { id: "closed", container: { open: false } },
      ],
    },
    carrying: true,
    facts: [{ subject: "rag", fact: "mass", value: mass }],
  };
  const resources = {
    resources: [
      {
        kind: "policies",
        path: "behavior.json",
        content: new TextEncoder().encode(
          JSON.stringify({
            type: "clockgrove.world-behavior-policy",
            policy: { environment: { discomfortThreshold: 4000 }, wellbeing: {} },
          }),
        ),
      },
    ],
  };
  const held = (objectId: string, personaId: string) => ({
    objectId,
    holder: { kind: "persona", personaId },
  });
  const sight = {
    moves: built ? 2 : 0,
    policy,
    anchor: "hall",
    observer: {
      personaId: "ada",
      senses: {
        ...emptyVisitorSenses,
        ...(found && {
          discoveries: [{ kind: "discovered", personaId: "ada", objectId: "secret" }],
        }),
        ...(shown && { shown: ["secret"] }),
        crossings: built
          ? [
              {
                kind: "moved",
                personaId: "ada",
                fromSpaceId: "hall",
                spaceId: "yard",
                exit: "back",
              },
            ]
          : [],
        burning: lit ? ["lamp"] : [],
      },
    },
    possessions: [
      held("other", "bob"),
      ...(lampInHand ? [held("lamp", "ada")] : []),
      ...(carry ? [held("rag", "ada")] : []),
    ],
  };
  const read = {
    state,
    sight,
    visitor,
    resources,
    person: (await import("../src/world-commands.js")).publicVisitor,
    authorization: { principalId: "owner" },
  } as unknown as SightedRead;
  return read;
}
async function around(options?: Parameters<typeof visitorRead>[0]) {
  const read = await visitorRead(options);
  const { policy: map, anchor, possessions, observer } = read.sight;
  const view = lookAsVisitor(map, anchor, read.state, possessions, observer);
  const turn = await readVisitorTurn(read);
  if (!view.ok || !turn.ok) throw Error("look refused");
  const look = { ...read, view } as unknown as Look;
  const fields = await Promise.all(
    [sensingLookFamily, carryingLookFamily, elementsLookFamily].map((f) => f.looks![0]!.show(look)),
  );
  fields.push(await commonsLookFamily.looks![1]!.show(look));
  const raw = { ...view, ...Object.assign({}, ...fields) };
  return { raw, app: decodeWorldLook(raw), desk: decodePrivateGameAnswer(turn.answer) };
}
it("isolates discovered, shown, brought and made things without sending the shelf record", async () => {
  async function privacy(options: Parameters<typeof visitorRead>[0]) {
    const turn = await readVisitorTurn(await visitorRead(options));
    if (!turn.ok) throw Error("look refused");
    expect(turn.answer).not.toHaveProperty("shelfPrivacy");
    return turn.shelfPrivacy;
  }
  expect(await privacy({})).toEqual({ persona: "ada", personal: false, personas: [], things: [] });
  expect(await privacy({ found: true })).toMatchObject({ personal: true, things: [] });
  expect(await privacy({ shown: true })).toMatchObject({ personal: true, things: [] });
  expect(await privacy({ brought: true })).toMatchObject({ personal: true, things: ["stone"] });
  expect(await privacy({ built: true })).toMatchObject({ personal: true, things: ["pot"] });
});
it("shows only perceived placements and light to apps and the desk", async () => {
  const seen = await around();
  const things = [
    { ...label("stone"), container: { id: "shelf", name: "shelf" } },
    label("shelf"),
    label("box"),
    { ...label("lamp"), lit: false },
  ];
  expect(seen.app.entities).toEqual(things);
  expect(seen.app.light).toBe("ambient");
  expect(seen.app.visibleFacts).toEqual(seen.desk.visibleFacts);
  expect(seen.app.visibleFacts).toContainEqual({
    subject: "stone",
    fact: "wetness",
    value: "soaked",
    words: "It is soaked through.",
    senses: ["sight"],
  });
  expect(seen.app.visibleFacts?.map((f) => f.subject)).not.toContain("secret");
  expect(seen.desk).toMatchObject({
    light: "ambient",
    look: { entities: things },
    inventory: [label("rag")],
  });
  expect(await around({ hidden: true })).toEqual(seen);
  const lit = await around({ dark: true, lit: true });
  expect(lit.app.light).toBe("illuminated");
  expect(lit.app.visibleFacts).toContainEqual({
    subject: "lamp",
    fact: "burning",
    value: "burning",
    words: "It is burning.",
    senses: ["sight"],
  });
  expect(lit.app.entities.at(-1)).toEqual({ ...label("lamp"), lit: true });
  expect(lit.desk.look).toMatchObject({ entities: lit.app.entities });
  const held = await around({ lit: true, lampInHand: true });
  expect(held.app.burning).toEqual(["lamp"]);
  expect(held.desk.inventory).toEqual([{ ...label("lamp"), lit: true }, label("rag")]);
});
it("says only the load band and its words when bearing a load", async () => {
  expect((await around({ carry: false })).app.load).toBeUndefined();
  expect((await around({ mass: 1 })).app.load).toEqual({
    band: "easy",
    words: "You carry what you have easily.",
  });
  expect((await around()).raw.load).toEqual({
    band: "heavy",
    words:
      "You are heavily laden: you move noisily, cannot climb and cannot squeeze through a tight way.",
  });
  expect((await around({ mass: 30000 })).app.load).toEqual({
    band: "too-much",
    words: "You carry more than you can.",
  });
});
it("feels only personal and held conditions without vision", async () => {
  for (const options of [{ dark: true }, { blind: true, lit: true }]) {
    const { raw, app, desk } = await around(options);
    expect(app.self).toEqual({ wetness: 5000, warm: false, cold: true });
    expect(raw.elements).toEqual([{ id: "rag", heat: "hot", wetness: "soaked" }]);
    expect(app.light).toBe("dark");
    expect(app.burning).toBeUndefined();
    expect(app.visibleFacts).toBeUndefined();
    expect(desk.visibleFacts).toBeUndefined();
    expect(JSON.stringify(desk)).not.toContain('"lit"');
    expect(JSON.stringify(desk)).not.toContain("stone");
    const none = await around({ ...options, touch: false });
    expect(none.raw.elements).toBeUndefined();
    expect(none.raw.self).toBeUndefined();
  }
});

it("counts only the visitor's own carried names as seen when screening a hint", async () => {
  const read = await visitorRead();
  let question = "";
  await screenedHint(
    read,
    {
      ok: true,
      fallback: "Look again.",
      hint: { gameId: "help", game: "Help", level: "nudge", text: "Use the rag." },
    },
    () => ({
      alias: "referee",
      plan({ state }) {
        question = state;
        return undefined;
      },
    }),
  );
  const { seen, unseen } = JSON.parse(question);
  expect(seen).toContain("rag");
  expect(unseen).not.toContain("rag");
  expect(seen).not.toContain("other");
  expect(unseen).toContain("other");
});

it("shares made things and only identifiable ways with the picture", async () => {
  const seen = await around({ built: true });
  expect(seen.desk.moves).toBe(2);
  expect(seen.app.made).toEqual([label("pot")]);
  expect(seen.desk.look).toMatchObject({ entities: [...seen.app.entities, label("pot")] });
  expect(altText(buildView(seen.desk)!)).toContain("stone (held by shelf)");
  const radio = (look: typeof seen.app) => readTurn({ world: worldTurnRecord({ look }) });
  expect(radio(seen.app)).toMatchObject({
    lines: [{ text: "hall" }, { text: "Here: stone in or on shelf, shelf, box, lamp, pot." }],
  });
  const dark = await around({ built: true, dark: true });
  expect(altText(buildView(dark.desk)!)).toContain("Ways out: back, arch.");
  expect(dark.desk.look).toMatchObject({
    exits: [{ name: "back" }, { name: "arch" }],
    entities: [],
  });
  expect(JSON.stringify(dark.desk)).not.toMatch(/yard|vault|secret|pot/);
  const blind = await around({ built: true, blind: true });
  expect(radio(blind.app)).toMatchObject({ dark: true, lines: [{ text: "You cannot see." }] });
  expect(blind.app).toMatchObject({ name: "Somewhere", entities: [], exits: [] });
  expect(blind.desk.look).toMatchObject({
    name: "Somewhere",
    entities: [],
    exits: [{ name: "back" }],
  });
  expect(JSON.stringify(blind.desk)).not.toMatch(/shelf|box|lamp|pot|yard|vault|secret/);
});
