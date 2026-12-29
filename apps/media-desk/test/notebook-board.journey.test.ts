// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 3
// test-claim: One visitor's notebook becomes a stable painted board with source threads and a separate released account.
import { readFile } from "node:fs/promises";
import { type NotebookPage } from "@clockgrove/client";
import { XMLParser } from "fast-xml-parser";
import sharp from "sharp";
import { expect, it, onTestFinished } from "vitest";
import { deskAndWorld } from "./allowed-world.js";
import { MediaDeskPictures } from "./media-pictures.js";

it("draws only the notebook, keeps guesses told, and adds the released account", async () => {
  const world = await deskAndWorld(1_000_000);
  onTestFinished(world.close);
  const client = new MediaDeskPictures({ deskUrl: world.url });
  const by = { kind: "visitor", id: "b", name: "Bo" } as const;
  const report = {
    kind: "told",
    by,
    at: "3",
    eventId: "c",
    about: [{ kind: "place", id: "gallery", name: "Chart gallery" }],
    text: "Bo said “Empty.”",
  } as const;
  const page: NotebookPage = {
    version: 1,
    entries: [
      {
        kind: "perceived",
        eventId: "a",
        at: "1",
        about: [{ kind: "place", id: "hall", name: "Lighthouse hall" }],
        text: "A lamp & a key.",
      },
      { kind: "perceived", heard: true, eventId: "b", at: "2", about: [], text: "Steps." },
      report,
      {
        ...report,
        eventId: "d",
        text: "Bo said “Gone.”",
        sources: [{ way: "guessed", claim: "Gone", words: "I guessed" }],
      },
    ],
  };
  expect(await client.board(page)).toBeNull();
  client.useSettings({
    ...(await world.read(["picture"], "pictures")),
    mediaPass: await world.recorded.worldPass("picture"),
  });
  const board = await client.board(page, { id: "game-1" });
  expect(board?.alt).toBe(
    [
      "Notebook",
      "Saw · Lighthouse hall · A lamp & a key.",
      "Heard · Steps.",
      "Told · Bo · Bo said “Empty.”",
      "Told · Guessed · Bo · Bo said “Gone.” · Speaker (guessed) “Gone” — I guessed",
    ].join("\n"),
  );
  const read = (svg: string) =>
    new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "" }).parse(svg).svg;
  const svg = read(board?.svg ?? "");
  expect(svg.width).toBe("320");
  expect(svg.line.map((line: Record<string, string>) => line["stroke-dasharray"])).toEqual([
    "none",
    "8 4",
    "12 4 2 4",
    "2 5",
  ]);
  expect(
    svg.text
      .filter((t: Record<string, string>) => t["font-size"] === "18")
      .map((t: Record<string, string>) => t["#text"]),
  ).toEqual(["Saw", "Heard", "Told", "Told · Guessed"]);
  // Read the start of each stroke in a phone-width monochrome rendering.
  const pixels = await sharp(Buffer.from(board?.svg ?? ""))
    .resize(320)
    .greyscale()
    .raw()
    .toBuffer();
  const strokes = svg.line.map(({ y1 }: { y1: string }) => {
    const at = Number(y1) * 320 + 10;
    return Array.from(pixels.subarray(at, at + 22), (value) => (value < 128 ? "#" : ".")).join("");
  });
  expect(strokes).toEqual([
    "######################",
    "########....########..",
    "############....##....",
    "##.....##.....##.....#",
  ]);
  // The ink sign's central mark is painted at the centre of the first pin.
  expect(pixels[92 * 320 + 50]).toBeLessThan(128);
  const piece = async (name: string) =>
    "data:image/svg+xml;base64," +
    (await readFile(
      new URL(`fixtures/pictures/ink/picture/pieces/${name}.svg`, import.meta.url),
      "base64",
    ));
  expect(svg.defs.map((d: { image: { href: string } }) => d.image.href)).toEqual([
    await piece("sign-hall"),
    await piece("person-visitor"),
  ]);
  expect(svg.use.map((pin: { href: string }) => pin.href)).toEqual(["#pin0", "#pin1", "#pin1"]);
  expect(board?.svg).not.toMatch(/Chart gallery|What really happened|Still there/u);
  const open = { id: "game-1", knowledge: { words: "Still there." } };
  const after = await client.board(page, open);
  expect(after?.alt).toBe(`${board?.alt}\nWhat really happened\nStill there.`);
  expect(after?.svg).toContain(">Still there.</text>");
  expect((await client.board(page))?.svg).toBe(board?.svg);
  expect((await client.board(page, open))?.svg).toBe(after?.svg);
});
