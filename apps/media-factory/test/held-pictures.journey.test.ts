// test-tier: 0
// test-seconds: 1
// test-claim: A thing a visitor put in a holder is in the picture's record with that holder,
//  drawn on the holder's token, named with it in the alt text, and never called no longer in
//  view; it is not new to the visitor who held it, and a thing moved between holders is a change.
//  A person whose spot the look gives stands there, and the others keep the row's first slots;
//  there the nearer is drawn over the farther, and a backdrop's light falls on both.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { paintingScene } from "@clockgrove/contracts";
import { createPictures, readLook } from "@clockgrove/media-factory/picture/index.js";
import {
  compare,
  factsOf,
  factsPrompt,
  readRequest,
} from "@clockgrove/media-factory/picture/paint.js";
import { decodeAnswer } from "@clockgrove/media-factory/picture/view.js";
import { expect, it } from "vitest";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const inkDir = here("fixtures/pictures/ink/picture");
// Ada's answers over HTTP from a lighthouse game, before and after she put the hammer she carried
// into the open chest in the hall.
const { before, after } = JSON.parse(
  await readFile(here("fixtures/pictures/held-answers.json"), "utf8"),
) as { before: unknown; after: unknown };

/** The picture's words in order, its wrapped lines joined. */
const textOf = (svg: string) =>
  [...svg.matchAll(/<text [^>]*>([^<]*)</gu)].map(([, words]) => words).join(" ");

/** Each image in the picture, named by the look file's key for its bytes, at its centre. */
async function tokens(svg: string): Promise<[string, number, number][]> {
  const look = JSON.parse(await readFile(`${inkDir}/look.json`, "utf8"));
  const byHash = new Map<string, string>();
  for (const [key, path] of Object.entries(look.pieces as Record<string, string>))
    byHash.set(
      createHash("sha256")
        .update(await readFile(`${inkDir}/${path}`))
        .digest("hex"),
      key,
    );
  return [
    ...svg.matchAll(
      /<image x="(-?\d+)" y="(-?\d+)" width="(\d+)" height="(\d+)" href="[^,]+,([^"]+)"/gu,
    ),
  ].map(([, x, y, w, h, base64]) => [
    byHash.get(createHash("sha256").update(Buffer.from(base64!, "base64")).digest("hex")) ?? "",
    Number(x) + Number(w) / 2,
    Number(y) + Number(h) / 2,
  ]);
}

it("shows a thing put in a holder with that holder, in the record, the picture and the alt text", async () => {
  const made = createPictures(await readLook(inkDir)).picture(after, before, []);
  if (typeof made === "string") throw new Error(made);
  expect(made.view.things.at(-1)).toEqual({
    id: "beacon.hammer",
    name: "Hammer",
    holder: { id: "beacon.chest", name: "Chest" },
  });
  expect(made.view.carried).toEqual([]);
  expect(made.view.since?.gone).toEqual([]);
  expect(made.alt).toContain("Hammer (held by Chest)");
  expect(made.alt).toContain("Since your last look: you put down Hammer.");
  expect(made.alt).not.toContain("no longer in view");

  // The eight loose things fill the eight slots, the Chest sixth; the Hammer sits on the Chest.
  const drawn = (await tokens(made.svg)).filter(([key]) => key === "thing");
  expect(drawn).toHaveLength(9);
  const [, x, y] = drawn[5]!;
  expect(drawn[8]).toEqual(["thing", x, y - 14]);
  expect(made.svg).not.toContain(">+1<");

  const plain = createPictures(undefined).picture(after, before, []);
  if (typeof plain === "string") throw new Error(plain);
  expect(plain.alt).toContain("Hammer (held by Chest)");
  expect(plain.alt).not.toContain("no longer in view");
  // The plain map has room for four of the nine things: the held one is among them.
  expect(textOf(plain.svg)).toContain("Hammer (held by Chest)");
  expect(plain.svg).toContain(">+5 more<");
});

type Thing = { id: string; name: string; description: string; container?: object };
/** The answer after, with `look.entities` and `inventory` as given. */
const answerWith = (entities: Thing[], inventory: Thing[] = []) => {
  const answer = after as { look: { entities: Thing[] } };
  return { ...answer, look: { ...answer.look, entities }, inventory };
};
const thing = (name: string, container?: string): Thing => ({
  id: `beacon.${name.toLowerCase()}`,
  name,
  description: `A ${name}.`,
  ...(container && { container: { id: `beacon.${container.toLowerCase()}`, name: container } }),
});

it("tells a thing moved between holders as a change, and a group's shared handle once", () => {
  const since = (then: Thing[], now: Thing[], before: Thing[] = [], after: Thing[] = []) => {
    const made = createPictures(undefined).picture(
      answerWith(now, after),
      answerWith(then, before),
      [],
    );
    if (typeof made === "string") throw new Error(made);
    return made.alt.split("Since your last look: ")[1];
  };
  const [chest, box] = [thing("Chest"), thing("Box")];
  const [loose, inChest, inBox] = [
    thing("Hammer"),
    thing("Hammer", "Chest"),
    thing("Hammer", "Box"),
  ];
  expect(since([chest, box, loose], [chest, box, inChest])).toBe("now held by Chest: Hammer.");
  expect(since([chest, box, inChest], [chest, box, inBox])).toBe("now held by Box: Hammer.");
  expect(since([chest, box, inChest], [chest, box, loose])).toBe(
    "no longer held by Chest: Hammer.",
  );
  // The Chest was only found now: the Hammer may have been in it all along.
  expect(since([loose], [chest, inChest])).toBe("now in view: Chest.");
  // One of two Tools held in the hands goes down; the other lay in the Chest already.
  const tools = [thing("Tools"), thing("Tools", "Chest")];
  expect(since([chest, tools[1]!], [chest, ...tools], [thing("Tools")])).toBe(
    "you put down Tools.",
  );
  // Others move Tools about: where some of them lie is told, never which.
  const [tool, stowed, boxed] = [...tools, thing("Tools", "Box")] as [Thing, Thing, Thing];
  const both = [chest, box];
  const inHand = [thing("Tools")];
  const some = (then: Thing[], now: Thing[], before?: Thing[], after?: Thing[]) =>
    since([...both, ...then], [...both, ...now], before, after);
  expect(some([tool], [tool, stowed])).toBe("now held by Chest: Tools.");
  expect(some([tool, stowed], [tool])).toBe("no longer held by Chest: Tools.");
  expect(some([tool, stowed], [tool, boxed])).toBe(
    "now held by Box: Tools. No longer held by Chest: Tools.",
  );
  expect(some([stowed], [boxed])).toBe("now held by Box: Tools.");
  expect(some([stowed], [tool, stowed])).toBe("now lying loose: Tools.");
  expect(some([tool, stowed], [stowed])).toBe("no longer lying loose: Tools.");
  expect(some([tool, stowed], [tool, stowed])).toBe("nothing changed.");
  // One stays in the hands while another is laid down, stowed or taken away.
  expect(some([], [tool], inHand, inHand)).toBe("now lying loose: Tools.");
  expect(some([], [stowed], inHand, inHand)).toBe("now held by Chest: Tools.");
  expect(some([tool], [], inHand, inHand)).toBe("no longer lying loose: Tools.");
  // The visitor's own hands say it already, but not which holder.
  expect(some([tool, stowed], [stowed], [], inHand)).toBe("you took Tools.");
  expect(some([tool], [tool, stowed], inHand)).toBe(
    "you put down Tools. Now held by Chest: Tools.",
  );
  // The Chest was only found now: Tools may have been in it all along.
  expect(since([tool], [chest, tool, stowed])).toBe("now in view: Chest.");
});

/** The things' tokens in the look file's picture of that answer. */
async function drawnThings(...answer: Parameters<typeof answerWith>) {
  const made = createPictures(await readLook(inkDir)).picture(answerWith(...answer));
  if (typeof made === "string") throw new Error(made);
  return (await tokens(made.svg)).filter(([key]) => key === "thing");
}

it("draws what a carried holder holds on that holder, in the carried row", async () => {
  const here = [thing("Desk"), thing("Hammer", "Chest")];
  const drawn = await drawnThings(here, [thing("Glass"), thing("Chest")]);
  // The Desk, the Glass and the Chest in their rows, then the Hammer half a token over the Chest.
  expect(drawn).toHaveLength(4);
  const [, x, y] = drawn[2]!;
  expect(y).toBe(390);
  expect(drawn[3]).toEqual(["thing", x, y - 14]);
});

it("draws a group's things that hold each other", async () => {
  const things = [thing("Boxes"), thing("Boxes", "Boxes"), thing("Crates", "Crates")];
  expect(await drawnThings(things)).toHaveLength(3);
});

it("gives every held thing its line on the plain map, past the box's room too", () => {
  const held = ["Axe", "Bell", "Coin", "Drum", "Egg", "Fan"];
  const made = createPictures(undefined).picture(
    answerWith([thing("Chest"), ...held.map((name) => thing(name, "Chest"))]),
  );
  if (typeof made === "string") throw new Error(made);
  for (const name of held) expect(textOf(made.svg)).toContain(`${name} (held by Chest)`);
  expect(made.svg).toContain(">+1 more<");
});

it("draws a shopkeeper, a guard and a gardener at their spots and visitors in the row", async () => {
  const look = (await readLook(inkDir))!;
  const spots = { shopkeeper: [150, -90], guard: [-170, 20], gardener: [40, 110] } as const;
  const person = (id: string, kind: string) => ({ id, name: id, kind });
  const visitors = [person("first", "visitor"), person("second", "visitor")];
  const residents = Object.keys(spots).map((id) => person(id, "inhabitant"));
  const drawn = async (people: object[]) => {
    const made = createPictures({ ...look, spots }).picture({ ...answerWith([]), people });
    if (typeof made === "string") throw new Error(made);
    const all = await tokens(made.svg);
    const [, x, y] = all.find(([key]) => key.startsWith("place."))!;
    return (kind: string) =>
      all
        .filter(([key]) => key === `person.${kind}`)
        .map(([, a, b]) => [a - x, b - y])
        .sort(([a], [b]) => a! - b!);
  };
  const mixed = await drawn([
    residents[0]!,
    visitors[0]!,
    residents[1]!,
    visitors[1]!,
    residents[2]!,
  ]);
  expect(mixed("inhabitant")).toEqual(Object.values(spots).sort(([a], [b]) => a - b));
  expect(mixed("visitor")).toEqual((await drawn(visitors))("visitor"));
  expect(mixed("visitor")).toHaveLength(2);
});

it("draws whoever stands nearer over what is behind them, in the light of the backdrop", async () => {
  const look = (await readLook(inkDir))!;
  const people = [{ id: "gardener", name: "Gardener", kind: "inhabitant" }];
  const drawn = async (y: number) => {
    const spots = { gardener: [0, y], "beacon.bed": [0, 0] } as const;
    const backdropLight = Object.fromEntries(
      [...look.pieces.keys()]
        .filter((key) => key.startsWith("place"))
        .map((key) => [key, "#8080ff"]),
    );
    const made = createPictures({ ...look, spots, backdropLight }).picture({
      ...answerWith([thing("Bed")], [thing("Glass")]),
      people,
    });
    if (typeof made === "string") throw new Error(made);
    const [, before, lit, after] = /^(.*)<g filter="url\(#light\)">(.*?)<\/g>(.*)$/su.exec(
      made.svg,
    )!;
    const keys = async (part: string) => (await tokens(part)).map(([key]) => key);
    expect(await keys(before!)).not.toContain("thing");
    // What the visitor carries is held up to the viewer, out of the place's light.
    expect(await keys(after!)).toEqual(["thing"]);
    return (await keys(lit!)).filter((key) => key !== "you");
  };
  expect(await drawn(10)).toEqual(["thing", "person.inhabitant"]);
  expect(await drawn(-10)).toEqual(["person.inhabitant", "thing"]);
});

it("asks for and checks a held thing's holder in a painting, so a move into one is another painting", () => {
  const facts = (entities: Thing[]) => {
    const answer = decodeAnswer(answerWith(entities));
    return factsOf(paintingScene(answer)!);
  };
  const loose = facts([thing("Chest"), thing("Hammer")]);
  const held = facts([thing("Chest"), thing("Hammer", "Chest")]);
  // The painting's name is made from the facts, so the loose hammer's is never sent for the held.
  expect(held).not.toEqual(loose);
  expect(factsPrompt(held)).toContain('"Hammer", in or on the piece "Chest"');
  const read = (hammer: object) =>
    readRequest({ bytes: new Uint8Array(), mediaType: "image/png" }).decode({
      light: "daylight",
      pieces: loose.pieces.map((p) => (p.words === "Hammer" ? { ...p, ...hammer } : p)),
    });
  expect(compare(held, read({ holder: "Chest" }))).toBe("match");
  expect(compare(held, read({}))).toBe("mismatch");
  expect(compare(held, read({ holder: "cant-tell" }))).toBe("cant-tell");
  expect(compare(loose, read({ holder: "Chest" }))).toBe("mismatch");
});
