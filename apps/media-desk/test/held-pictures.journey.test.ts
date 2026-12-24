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
});
