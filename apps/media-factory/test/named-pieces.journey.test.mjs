// test-tier: 0
// test-seconds: 1
// test-claim: Author tiles and portraits replace common references and invalidate shipped paintings when edited.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paintingKey, paintingScene } from "@clockgrove/contracts";
import sharp from "sharp";
import { expect, onTestFinished, test } from "vitest";
import { pictureSettings } from "../../../infra/media-factory.ts";
import {
  readPaintings,
  reportPaintings,
  savePainting,
} from "../../../packages/world-toolchain/src/shipped-scenes.mjs";
import { digestOf } from "../src/picture/check.ts";
import { sceneLayout } from "../src/picture/draw.ts";
import { parseLook } from "../src/picture/look.ts";
import { paintRequest } from "../src/picture/paint.ts";
import { file, files, ink } from "./fixture.mjs";

const { ada } = JSON.parse(file("pictures/answers.json"));
const hall = ada[0];
const tile = "place:beacon.hall";
const portrait = "person:visitor-person-2";
const style = { ...ink, pieces: { ...ink.pieces, [tile]: "hall.svg", [portrait]: "bo.svg" } };
const art = {
  ...files,
  "hall.svg": files[ink.pieces["place.lantern"]],
  "bo.svg": files[ink.pieces.you],
};
const load = (assets) => parseLook(style, async (path) => Buffer.from(assets[path], "base64"));
const settings = pictureSettings(style, art);

test("named references replace the tile and portrait in the layout and painter request", async () => {
  const look = await load(art);
  const scene = paintingScene(hall, settings);
  expect(scene.placePiece).toBe(tile);
  expect(scene.people).toEqual([{ name: "Bo", kind: "visitor", piece: portrait }]);
  const layout = sceneLayout(scene, look);
  const { prompt, references } = await paintRequest(scene, look);
  expect(prompt).toContain('Draw "Bo" as a visitor with person:visitor-person-2.');
  for (const key of [tile, portrait]) {
    const data = art[style.pieces[key]];
    expect(layout).toContain(data);
    expect(Buffer.from(references.find((r) => r.label === key).bytes)).toEqual(
      await sharp(Buffer.from(data, "base64")).png().toBuffer(),
    );
  }
  for (const key of ["place.daylight", "person.visitor"]) {
    expect(layout).not.toContain(files[ink.pieces[key]]);
    expect(references.map((r) => r.label)).not.toContain(key);
  }
});

test("shipped pair goes out of date after either author file changes", async () => {
  const folder = await mkdtemp(join(tmpdir(), "hall-"));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const scene = paintingScene(hall, settings, "shipped");
  const look = await load(art);
  const { pictureLookDigest } = settings;
  expect(digestOf(look)).toBe(pictureLookDigest);
  const key = await paintingKey(scene, pictureLookDigest, "painter");
  const [layout] = (await paintRequest(scene, look)).references;
  await savePainting(
    folder,
    key,
    {
      scene,
      pictureLookDigest,
      painter: "painter",
      reader: "reader",
      recipe: 1,
      spentMicrousd: 0,
      type: "image/png",
      alt: "Hall",
    },
    Buffer.from(layout.bytes),
  );
  const saved = await readPaintings(folder);
  expect(saved.get(key).scene).toMatchObject({ placePiece: tile, people: [{ piece: portrait }] });
  for (const path of ["hall.svg", "bo.svg"]) {
    const edited = { ...art, [path]: files[ink.pieces.new] };
    const digest = digestOf(await load(edited));
    expect(pictureSettings(style, edited).pictureLookDigest).toBe(digest);
    const next = await paintingKey(scene, digest, "painter");
    expect(next).not.toBe(key);
    const messages = [];
    reportPaintings(saved, new Map([[next, scene]]), digest, "painter", (...args) =>
      messages.push(args.join(" ")),
    );
    expect(messages).toEqual([`Lighthouse hall ${key} out of date`]);
  }
});

test("common key stays identical for the original ink hall", async () => {
  const { pictureLookDigest, thingIds } = pictureSettings(ink, files);
  expect(await paintingKey(paintingScene(hall, thingIds), pictureLookDigest, "painter")).toBe(
    "ed3e6b660aa5c3a152087a16a857b4fcb581baf446727fe45f4865afc127cef8",
  );
});

test("reference sources are exactly the current layout and author's pieces across turns", async () => {
  const look = await parseLook(ink, async (path) => Buffer.from(files[path], "base64"));
  for (const turn of [ada[0], ada[2], ada[0]]) {
    const scene = paintingScene(turn);
    const { references } = await paintRequest(scene, look);
    const [layout, ...pieces] = references;
    expect(layout.role).toBe("layout");
    expect(Buffer.from(layout.bytes)).toEqual(
      await sharp(Buffer.from(sceneLayout(scene, look)))
        .png()
        .toBuffer(),
    );
    for (const piece of pieces) {
      expect(piece.role).toBe("piece");
      const original = files[ink.pieces[piece.label]];
      expect(Buffer.from(piece.bytes)).toEqual(
        await sharp(Buffer.from(original, "base64")).png().toBuffer(),
      );
    }
  }
});
