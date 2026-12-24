// test-tier: 0
// test-seconds: 1
// test-claim: A thing a visitor put in a holder is in the picture's record with that holder,
//  drawn on the holder's token, named with it in the alt text, and never called no longer in
//  view.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createPictures, readLook } from "../src/picture/index.js";
import { compare, factsOf, factsPrompt, readRequest } from "../src/picture/paint.js";
import { buildView, decodeAnswer } from "../src/picture/view.js";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const inkDir = here("fixtures/pictures/ink/picture");
// Ada's answers over HTTP from a lighthouse game, before and after she put the hammer she carried
// into the open chest in the hall.
const { before, after } = JSON.parse(
  await readFile(here("fixtures/pictures/held-answers.json"), "utf8"),
) as { before: unknown; after: unknown };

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
  const made = createPictures(await readLook(inkDir)).picture(after, before);
  if (typeof made === "string") throw new Error(made);
  expect(made.view.things.at(-1)).toEqual({
    id: "beacon.hammer",
    name: "Hammer",
    new: true,
    holder: { id: "beacon.chest", name: "Chest" },
  });
  expect(made.view.carried).toEqual([]);
  expect(made.view.since?.gone).toEqual([]);
  expect(made.alt).toContain("Hammer (held by Chest, new)");
  expect(made.alt).toContain("Since your last look: nothing changed.");
  expect(made.alt).not.toContain("no longer in view");

  // The eight loose things fill the eight slots, the Chest sixth; the Hammer sits on the Chest.
  const drawn = (await tokens(made.svg)).filter(([key]) => key === "thing");
  expect(drawn).toHaveLength(9);
  const [, x, y] = drawn[5]!;
  expect(drawn[8]).toEqual(["thing", x, y - 14]);
  expect(made.svg).not.toContain(">+1<");

  const plain = createPictures(undefined).picture(after, before);
  if (typeof plain === "string") throw new Error(plain);
  expect(plain.alt).toContain("Hammer (held by Chest, new)");
  expect(plain.alt).not.toContain("no longer in view");
  // The plain map has room for four of the nine things: the held one is among them.
  expect(plain.svg).toContain(">Hammer (held by Chest, new)<");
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

it("draws what a carried holder holds on that holder, in the carried row", async () => {
  const pictures = createPictures(await readLook(inkDir));
  const made = pictures.picture(
    answerWith([thing("Desk"), thing("Hammer", "Chest")], [thing("Glass"), thing("Chest")]),
  );
  if (typeof made === "string") throw new Error(made);
  const drawn = (await tokens(made.svg)).filter(([key]) => key === "thing");
  // The Desk, the Glass and the Chest in their rows, then the Hammer half a token over the Chest.
  expect(drawn).toHaveLength(4);
  const [, x, y] = drawn[2]!;
  expect(y).toBe(390);
  expect(drawn[3]).toEqual(["thing", x, y - 14]);
});

it("draws a group's things that hold each other", async () => {
  const pictures = createPictures(await readLook(inkDir));
  for (const entities of [[thing("Boxes"), thing("Boxes", "Boxes")], [thing("Boxes", "Boxes")]]) {
    const made = pictures.picture(answerWith(entities));
    if (typeof made === "string") throw new Error(made);
    expect((await tokens(made.svg)).filter(([key]) => key === "thing")).toHaveLength(
      entities.length,
    );
  }
});

it("gives every held thing its line on the plain map, past the box's room too", () => {
  const held = ["Axe", "Bell", "Coin", "Drum", "Egg", "Fan"];
  const made = createPictures(undefined).picture(
    answerWith([thing("Chest"), ...held.map((name) => thing(name, "Chest"))]),
  );
  if (typeof made === "string") throw new Error(made);
  for (const name of held) expect(made.svg).toContain(`${name} (held by Chest)<`);
  expect(made.svg).toContain(">+1 more<");
});

it("asks for and checks a held thing's holder in a painting, so a move into one is another painting", () => {
  const facts = (entities: Thing[]) => {
    const answer = decodeAnswer(answerWith(entities));
    return factsOf(buildView(answer)!, answer);
  };
  const loose = facts([thing("Chest"), thing("Hammer")]);
  const held = facts([thing("Chest"), thing("Hammer", "Chest")]);
  // The painting's name is made from the facts, so the loose hammer's is never sent for the held.
  expect(held).not.toEqual(loose);
  expect(factsPrompt(held)).toContain("«Hammer», in or on the piece «Chest»");
  const read = (hammer: object) =>
    readRequest({ bytes: new Uint8Array(), mediaType: "image/png" }).decode({
      light: "daylight",
      pieces: [
        { kind: "place", words: "Lighthouse hall" },
        { kind: "way", words: "north" },
        { kind: "way", words: "east" },
        { kind: "thing", words: "Chest" },
        { kind: "thing", words: "Hammer", ...hammer },
      ],
    });
  expect(compare(held, read({ holder: "Chest" }))).toBe("match");
  expect(compare(held, read({}))).toBe("mismatch");
  expect(compare(held, read({ holder: "cant-tell" }))).toBe("cant-tell");
  expect(compare(loose, read({ holder: "Chest" }))).toBe("mismatch");
});
