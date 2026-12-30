// test-tier: 0
// test-seconds: 2
// test-claim: The checked painting and its key depend on exactly the visible scene across recorded plays, with no player's name.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PAINTING_RECIPE, paintingKey, paintingScene } from "@clockgrove/contracts";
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
import {
  BOARD_FACTS,
  compare,
  decodeForm,
  factBoard,
  factsOf,
  paintRequest,
  readRequest,
} from "../src/picture/paint.ts";
import { answer, art, file, files, ink } from "./fixture.mjs";

const { ada, bo } = JSON.parse(file("pictures/answers.json"));
const look = await parseLook(ink, async (path) => Buffer.from(files[path], "base64"));
const { pictureLookDigest, thingIds } = pictureSettings(ink, files);
const key = (scene) => paintingKey(scene, pictureLookDigest, "painter");
const bytes = async (scene) =>
  JSON.stringify(await paintRequest(scene, look), (_, v) =>
    v instanceof Uint8Array ? Buffer.from(v).toString("base64") : v,
  );
const hash = (data) => createHash("sha256").update(data).digest("hex");

test("only the scene reaches the painter, reader and board", async () => {
  const scene = paintingScene(answer);
  const facts = factsOf(scene);
  expect(facts).toEqual(JSON.parse(art.readings.cave));
  expect(BOARD_FACTS).toEqual(JSON.parse(art.readings.board));
  expect(readRequest(await factBoard()).prompt).not.toMatch(/carried|gauge|band/iu);
  const request = await paintRequest(scene, look);
  expect(request.prompt).not.toMatch(/carried|gauge|band|Lantern"/u);
  expect(request.references.map((r) => r.label)).toEqual([
    "the drawn picture of this moment",
    "place.lantern",
    "place.near",
    "thing",
  ]);
  const hall = await paintRequest(paintingScene(art.cave[2]), look);
  expect(hall.prompt).not.toMatch(/"Coin"|"Lantern"|gauge|carried|band/u);
  const rope = { name: "Rope", piece: "thing" };
  for (const [job, room] of [
    [
      request,
      {
        place: "Long cave",
        ways: ["Bat hall"],
        things: [{ name: "Coin", piece: "thing", count: 2 }, rope],
      },
    ],
    [hall, { place: "Bat hall", ways: ["Long cave"], things: [rope] }],
  ]) {
    const svg = sceneLayout({ ...room, light: "lantern", people: [] }, look);
    const layout = await sharp(Buffer.from(svg)).png().toBuffer();
    expect(job.references[0].bytes).toEqual(new Uint8Array(layout));
  }
  expect(compare(facts, decodeForm(facts))).toBe("match");
  for (const kind of ["carried", "gauge"]) {
    const extra = { ...facts, pieces: [...facts.pieces, { kind, words: "Lantern" }] };
    expect(compare(facts, decodeForm(extra))).toBe("mismatch");
  }
});

test("identity ignores the player and turn but follows every painted field", async () => {
  expect(digestOf(look)).toBe(pictureLookDigest);
  expect(digestOf(undefined)).toBe(pictureSettings().pictureLookDigest);
  expect(
    pictureSettings({ ...ink, pieces: { ...ink.pieces, "thing:lamp": ink.pieces.thing } }, files)
      .thingIds,
  ).toEqual(["lamp"]);
  const lamp = {
    id: "lamp",
    name: " Cafe\u0301 ",
    lit: true,
    container: { id: "box", name: " Box " },
  };
  const person = { id: "friend", name: "Ada", kind: "visitor" };
  const base = {
    ...answer,
    people: [person],
    look: { ...answer.look, entities: [lamp, ...answer.look.entities] },
  };
  const scene = paintingScene(base);
  expect(scene.things).toContainEqual({
    name: "Café",
    lit: true,
    holder: "Box",
    piece: "thing.lit",
  });
  expect(paintingScene({ ...base, light: "dark" })).toBeUndefined();
  const id = await key(scene);
  expect(id).toBe(
    hash(JSON.stringify(["painting", PAINTING_RECIPE, pictureLookDigest, "painter", scene])),
  );
  const other = {
    ...base,
    gameId: "another",
    guestId: "self",
    turn: 100,
    moves: 10,
    score: 42,
    inventory: [],
    lightLeft: { ...answer.lightLeft, left: 0 },
    changes: [{ text: "gone" }],
    people: [person, { ...person, id: "self" }],
    look: { ...base.look, description: "new", entities: base.look.entities.toReversed() },
  };
  expect(await key(paintingScene(other))).toBe(id);
  const change = (fields) => paintingScene({ ...base, look: { ...base.look, ...fields } });
  for (const variant of [
    change({ name: "West" }),
    change({ exits: [] }),
    change({ entities: [lamp, ...base.look.entities] }),
    ...[{ name: "New" }, { lit: false }, { container: undefined }].map((patch) =>
      change({ entities: [{ ...lamp, ...patch }, ...answer.look.entities] }),
    ),
    paintingScene(base, ["lamp"]),
    paintingScene({ ...base, light: "daylight" }),
    paintingScene({ ...base, people: [{ ...person, kind: "inhabitant" }] }),
    paintingScene({ ...base, people: [person, { ...person, id: "bo", name: "Bo" }] }),
  ])
    expect(await key(variant)).not.toBe(id);
  const crowd = [
    person,
    { ...person, id: "bo", name: "Bo" },
    { ...person, id: "mara", name: "Visitor 1", kind: "inhabitant" },
  ];
  const met = paintingScene({ ...base, people: crowd });
  const { prompt } = await paintRequest(met, look);
  expect(prompt.match(/a person, named .*|Draw .* as a .*/gu)).toEqual([
    'a person, named "Visitor 1"',
    'a person, named "visitor 2"',
    'a person, named "visitor 3"',
    'Draw "Visitor 1" as a inhabitant.',
    'Draw "visitor 2" as a visitor.',
    'Draw "visitor 3" as a visitor.',
  ]);
  expect(JSON.stringify(met) + prompt).not.toMatch(/Ada|\bBo\b/u);
  expect(await key(paintingScene({ ...base, people: [{ ...person, name: "Bo" }] }))).toBe(id);
  expect(await paintingKey(scene, pictureLookDigest, "other")).not.toBe(id);
  expect(await paintingKey(scene, pictureLookDigest, "painter", 1)).not.toBe(id);
  expect(
    pictureSettings({ ...ink, radio: { voices: {} }, sounds: {} }, files).pictureLookDigest,
  ).toBe(pictureLookDigest);
  for (const digest of [
    pictureSettings({ ...ink, style: "charcoal" }, files),
    pictureSettings({ ...ink, size: [900, 700] }, files),
    pictureSettings(ink, { ...files, [ink.pieces.thing]: "YWJj" }),
  ])
    expect(await paintingKey(scene, digest.pictureLookDigest, "painter")).not.toBe(id);
});

test("same key iff identical prompt, style and every reference across the recorded plays", async () => {
  const asks = [];
  for (const turn of [...ada, ...bo, ...art.cave, ...art.shared]) {
    const scene = paintingScene(turn, thingIds);
    if (scene) asks.push([await key(scene), await bytes(scene)]);
  }
  expect(new Set(asks.map(([id]) => id)).size).toBeLessThan(asks.length);
  for (const [id, request] of asks)
    for (const [other, body] of asks) expect(id === other).toBe(request === body);
});

test("recipe and three complete request byte digests move together", async () => {
  const scenes = [ada[0], ada[2], bo[1]].map((turn) => paintingScene(turn, thingIds));
  const digests = await Promise.all(scenes.map(async (scene) => hash(await bytes(scene))));
  expect([PAINTING_RECIPE, ...digests]).toEqual([
    4,
    "6de0e06868f9ae54cdb760f8685aeb06f4bdeda7722dd0f321bb5288a0afa0d9",
    "14d109aaff4e6b8d3a9b424ef6c4e0cd084c170f222515f6de846d0dc6083428",
    "3fdbf81eda20e26a4a99254242fa2ed89b86308eebced96416525bf8b4f42eb5",
  ]);
});

test("free band draws the inventory, remaining light and change together", async () => {
  const { run } = await import("../src/jobs.ts");
  const body = { answer: bo[1], before: bo[0], seen: [], layout: "band", look: ink, files };
  const drawn = await run("draw", body, new Uint8Array());
  expect(drawn.type).toBe("image/png");
  expect(drawn.alt).toBe("You carry: Hammer (not lit). Since your last look: you took Hammer.");

  const lamp = await run("draw", { ...body, answer, before: undefined }, new Uint8Array());
  expect(lamp.alt).toContain("Lantern: 7 of 10 left.");
  const low = await run(
    "draw",
    {
      ...body,
      answer: { ...answer, lightLeft: { ...answer.lightLeft, left: 0 } },
      before: undefined,
    },
    new Uint8Array(),
  );
  expect(low.alt).toContain("Lantern: 0 of 10 left.");
  expect(Buffer.compare(lamp.bytes, low.bytes)).not.toBe(0);
});

const hall = ada[0];
const tile = "place:beacon.hall";
const portrait = "person:visitor-person-2";
const style = { ...ink, pieces: { ...ink.pieces, [tile]: "hall.svg", [portrait]: "bo.svg" } };
const namedFiles = {
  ...files,
  "hall.svg": files[ink.pieces["place.lantern"]],
  "bo.svg": files[ink.pieces.you],
};
const load = (assets) => parseLook(style, async (path) => Buffer.from(assets[path], "base64"));
const settings = pictureSettings(style, namedFiles);

test("named references replace the tile and portrait in the layout and painter request", async () => {
  const look = await load(namedFiles);
  const scene = paintingScene(hall, settings);
  expect(scene.placePiece).toBe(tile);
  expect(scene.people).toEqual([{ name: "visitor", kind: "visitor", piece: portrait }]);
  const layout = sceneLayout(scene, look);
  const { prompt, references } = await paintRequest(scene, look);
  expect(prompt).toContain('Draw "visitor" as a visitor with portrait:visitor.');
  expect(prompt + references.map((r) => r.label)).not.toMatch(/visitor-person-2|\bBo\b/u);
  const crowd = [{ id: "cy", name: "Cy", kind: "visitor" }, ...hall.people];
  for (const people of [crowd, crowd.toReversed()])
    expect(paintingScene({ ...hall, people }, settings).people).toEqual([
      { name: "visitor 1", kind: "visitor", piece: portrait },
      { name: "visitor 2", kind: "visitor" },
    ]);
  for (const [key, label] of [
    [tile, tile],
    [portrait, "portrait:visitor"],
  ]) {
    const data = namedFiles[style.pieces[key]];
    expect(layout).toContain(data);
    expect(Buffer.from(references.find((r) => r.label === label).bytes)).toEqual(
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
  const scene = paintingScene({ ...hall, living: true, light: "ambient" }, settings, "shipped");
  const look = await load(namedFiles);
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
      recipe: PAINTING_RECIPE,
      spentMicrousd: 0,
      type: "image/png",
      alt: "Hall",
    },
    Buffer.from(layout.bytes),
  );
  const saved = await readPaintings(folder);
  expect(saved.get(key).scene).toMatchObject({ placePiece: tile, people: [{ piece: portrait }] });
  for (const path of ["hall.svg", "bo.svg"]) {
    const edited = { ...namedFiles, [path]: files[ink.pieces.new] };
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
  expect(await paintingKey(paintingScene(hall, thingIds), pictureLookDigest, "painter")).toBe(
    "2b7c4b351507b4b995e286a8e3c5de16bc5dd8d45c67a31bbf86a5c27cebd627",
  );
});

test("reference sources are exactly the current layout and author's pieces across turns", async () => {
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
