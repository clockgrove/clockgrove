// test-tier: 0
// test-seconds: 3
// test-claim: The checked painting and its key depend on exactly the visible scene across recorded plays and three authored looks, including artwork assignments, reader qualification and fallback drawings for mismatches and overflow, with no player's name.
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
import { createPaintings, createPictures, parseLook } from "../src/picture/index.ts";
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

test("reader distinguishes sky light from a lamp alone", () => {
  const rules = [
    "daylight: Sky light seen directly or entering through a window or opening, even with lamps or fires.",
    "illuminated: Lamp or fire light only.",
    "dark: Neither source gives light.",
    "Daylit window with a lit lantern: daylight.",
    "Daylit window with an unlit lantern: daylight.",
    "Lit lantern alone: illuminated.",
  ];
  for (const facts of [undefined, factsOf(paintingScene(answer))]) {
    expect(readRequest({}, facts).prompt).toContain(rules.join("\n"));
  }
});

test("dark and bright readings cannot substitute for each other", () => {
  for (const bright of ["daylight", "illuminated"]) {
    for (const [light, read] of [
      ["dark", bright],
      [bright, "dark"],
    ]) {
      expect(compare({ light, pieces: [] }, decodeForm({ light: read, pieces: "nothing" }))).toBe(
        "mismatch",
      );
    }
  }
});

test("refusal records name the differing fact without lettering", () => {
  const piece = {
    kind: "thing",
    words: "private label",
    lit: false,
    states: ["private caption"],
    holder: "private holder",
    number: 2,
  };
  const facts = { light: "ambient", pieces: [piece] };
  const records = [];
  const check = (light, pieces, verdict, difference) => {
    expect(compare(facts, decodeForm({ light, pieces }), (line) => records.push(line))).toBe(
      verdict,
    );
    expect(records.splice(0)).toEqual(
      difference ? ["clockgrove-media: painting refused " + difference] : [],
    );
  };
  check("daylight", [piece], "match");
  check("illuminated", [piece], "mismatch", "fact=light expected=daylight read=illuminated");
  check("cant-tell", [piece], "cant-tell", "fact=light expected=daylight read=cant-tell");
  check("daylight", "nothing", "mismatch", "fact=pieces expected=1 read=0");
  check("daylight", [{ ...piece, lit: true }], "mismatch", "fact=lit expected=false read=true");
  check(
    "daylight",
    [{ ...piece, lit: "cant-tell" }],
    "cant-tell",
    "fact=lit expected=known read=cant-tell",
  );
  check("daylight", [{ ...piece, number: 3 }], "mismatch", "fact=number expected=2 read=3");
  check(
    "daylight",
    [{ ...piece, sample: "cant-tell" }],
    "cant-tell",
    "fact=sample expected=known read=cant-tell",
  );
  for (const fact of ["words", "states", "holder"]) {
    const value = fact === "states" ? ["private reading"] : "private reading";
    check(
      "daylight",
      [{ ...piece, [fact]: value }],
      "mismatch",
      "fact=" + fact + " expected=present read=different",
    );
  }
});

test("painting source states are visible and checked independently of captions", async () => {
  const scene = (lit, facts = []) =>
    paintingScene(
      {
        ...answer,
        living: true,
        light: "ambient",
        people: [],
        look: {
          ...answer.look,
          name: "Hut",
          exits: [],
          entities: [
            { id: "lamp", name: "Lantern", lit },
            { id: "stove", name: "Stove", lit: true },
            { id: "box", name: "Box" },
          ],
        },
        visibleFacts: [
          {
            subject: "lamp",
            fact: "lit",
            value: lit ? "lit" : "unlit",
            words: lit ? "It is lit." : "It is unlit.",
          },
        ],
      },
      { facts },
    );
  const out = scene(false);
  const on = scene(true);
  expect(await key(out)).not.toBe(await key(on));
  const request = await paintRequest(out, look);
  expect(request.prompt).toContain('"Lantern", out (no flame or glow)');
  expect(request.prompt).toContain('"Stove", lit');
  expect(request.prompt).not.toContain("unlit");
  const expected = factsOf(out);
  const reader = readRequest(request.references[0], expected);
  expect(reader.prompt).toContain('"lit":true');
  expect(reader.prompt).toContain('["Lantern","Stove"]');
  expect(reader.prompt).toBe(readRequest(request.references[0], factsOf(on)).prompt);
  const verdict = (lamp, stove = true) =>
    compare(
      expected,
      reader.decode({
        light: "daylight",
        pieces: [
          { kind: "place", words: "Hut" },
          { kind: "thing", words: "Lantern", ...lamp },
          { kind: "thing", words: "Stove", lit: stove },
          { kind: "thing", words: "Box" },
        ],
      }),
    );
  expect(verdict({ lit: false })).toBe("match");
  expect(verdict({ lit: true })).toBe("mismatch");
  expect(verdict({ lit: true }, false)).toBe("mismatch");
  expect(verdict({ lit: false }, false)).toBe("mismatch");
  expect(verdict({})).toBe("mismatch");
  expect(verdict({ lit: "cant-tell" })).toBe("cant-tell");
  const captions = (lit) =>
    factsOf(scene(lit, ["lit"])).pieces.map(({ words, states }) => [words, states]);
  expect(captions(true)).toContainEqual(["Lantern", ["It is lit."]]);
  expect(captions(false)).toContainEqual(["Lantern", undefined]);
  expect(captions(false)).toContainEqual(["Stove", ["lit"]]);
});

test("painting source states distinguish namesakes in different holders", async () => {
  const scene = paintingScene(
    {
      ...answer,
      living: true,
      light: "ambient",
      people: [],
      visibleFacts: [],
      look: {
        ...answer.look,
        name: "Hut",
        exits: [],
        entities: [
          { id: "hearth", name: "Hearth" },
          { id: "basket", name: "Basket" },
          { id: "a", name: "Log", container: { id: "hearth", name: "Hearth" }, lit: true },
          { id: "b", name: "Log", container: { id: "basket", name: "Basket" } },
        ],
      },
    },
    { facts: [] },
  );
  const request = await paintRequest(scene, look);
  expect(request.prompt).toContain('"Log", out (no flame or glow), in or on the piece "Basket"');
  const facts = factsOf(scene);
  const reader = readRequest(request.references[0], facts);
  expect(reader.prompt).toContain("every thing labelled with one of these names");
  expect(reader.prompt).toContain('["Log"]');
  const verdict = (burning, stored) =>
    compare(
      facts,
      reader.decode({
        light: "daylight",
        pieces: [
          { kind: "place", words: "Hut" },
          { kind: "thing", words: "Hearth" },
          { kind: "thing", words: "Basket" },
          { kind: "thing", words: "Log", holder: "Basket", lit: stored },
          { kind: "thing", words: "Log", holder: "Hearth", lit: burning },
        ],
      }),
    );
  expect(verdict(true, false)).toBe("match");
  expect(verdict(false, true)).toBe("mismatch");
  expect(verdict(true, true)).toBe("mismatch");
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
    states: ["lit"],
    holder: "Box",
    piece: "thing",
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
    8,
    "c925be5ab70b2fa5b8ba1c0d4b9cc58574e296d35cd642c7783de8048eb5c479",
    "0c706b4bfd4b4784e8a2d5496fa9361c06d0ec520e7442ec7d5e9e0d8472e0a3",
    "58c2a21b698d46f3858e782a2b88b926d1ca6cec3da3037f711e05ce89f766cc",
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
  "hall.svg": files["pieces/place-lantern.svg"],
  "bo.svg": files[ink.pieces.you],
};
const load = (assets) => parseLook(style, async (path) => Buffer.from(assets[path], "base64"));
const settings = pictureSettings(style, namedFiles);

test("darkness hides a remembered named backdrop", async () => {
  const { svg } = createPictures(await load(namedFiles)).picture({ ...hall, light: "dark" });
  expect(svg).toContain(files[ink.pieces["place.dark"]]);
  expect(svg).not.toContain(namedFiles["hall.svg"]);
});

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

test("common key stays identical for daylight and lantern turns without states", async () => {
  const cave = paintingScene(answer);
  expect(await key(cave)).toBe("f1b15a1a4838de3f184e3853b66da1aee74c8f0f374da917c6efe25c219f9df9");
  expect(hash(await bytes(cave))).toBe(
    "a37a376b9f8847c28773781746fa0049338f44e46d809bc6268cd621a4c156af",
  );
  expect(await paintingKey(paintingScene(ada[1], thingIds), pictureLookDigest, "painter")).toBe(
    "25b23b3d47f443ee5dd346d3f9bde199c51f1db1b6687a0b2a05463921bbaf57",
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

const samplePiece = (key) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><title>${key}</title><circle cx="10" cy="10" r="8" fill="#246"/></svg>`,
  );
const fact = (subject, fact, value) => ({ subject, fact, value, words: value, senses: ["sight"] });

test("only selected sightings choose variants and captions in three worlds", async () => {
  for (const [place, item, state, value, condition, weather] of [
    ["Hangar", "Probe", "power", "Charged", "pressure", "Vacuum"],
    ["Orchard", "Pear", "growth", "Ripe", "season", "Autumn"],
    ["Theatre", "Curtain", "fold", "Pleated", "show", "Finale"],
  ]) {
    const family = "family:props@" + state + "=" + value;
    const own = "thing:first@" + state + "=" + value;
    const backdrop = "place:room@" + condition + "=" + weather;
    const shared = "thing@" + state + "=" + value;
    const keys = [
      ...Object.keys(ink.pieces),
      family,
      own,
      shared,
      backdrop,
      "person.visitor@pose=Still",
      "thing:first",
      "place:room",
      "place@" + condition + "=" + weather,
    ];
    const raw = {
      ...ink,
      kind: "card",
      size: [960, 500],
      places: { [place]: { short: place, sign: "sign.hall" } },
      facts: [state, condition, "pose", "wear", "wind"],
      families: { first: "props", second: "props" },
      spots: { second: [95, -70] },
      pieces: Object.fromEntries(keys.map((k) => [k, k + ".svg"])),
    };
    const files = Object.fromEntries(
      keys.map((k) => [k + ".svg", samplePiece(k).toString("base64")]),
    );
    const look = await parseLook(raw, async (p) => Buffer.from(files[p], "base64"));
    const settings = pictureSettings(raw, files);
    const entities = ["first", "second", "third"].map((id, i) => ({
      id,
      name: item + i,
      description: item,
    }));
    const turn = {
      ...answer,
      living: true,
      light: "ambient",
      inventory: [],
      people: [{ id: "guest-x", name: "Private", kind: "visitor" }],
      look: { ...answer.look, spaceId: "room", name: place, exits: [], entities },
      visibleFacts: [
        ...entities.map(({ id }) => fact(id, state, value)),
        fact("here", condition, weather),
        fact("guest-x", "pose", "Still"),
        fact("second", "wear", "Worn"),
        fact("here", "wind", "Gusts"),
        fact("first", "secret", "Hidden"),
        fact("absent", "pose", "Unseen"),
      ],
    };
    const pictures = createPictures(look);
    const before = {
      ...turn,
      turn: 0,
      look: { ...turn.look, entities: [...entities].reverse() },
      visibleFacts: turn.visibleFacts.slice(0, 3),
    };
    const previous = pictures.picture(before);
    const now = pictures.picture(turn, before);
    const scene = paintingScene(turn, settings);
    expect(scene.placePiece).toBe(backdrop);
    expect(scene.things.map((t) => t.piece)).toEqual([own, family, shared]);
    expect(scene.people[0]).toEqual({
      name: "visitor",
      kind: "visitor",
      piece: "person.visitor@pose=Still",
      states: ["Still"],
    });
    const layout = sceneLayout(scene, look);
    const { references, prompt } = await paintRequest(scene, look);
    for (const key of [own, family, shared, backdrop, "person.visitor@pose=Still"]) {
      expect(references.map((r) => r.label)).toContain(
        key === "person.visitor@pose=Still" ? "portrait:visitor" : key,
      );
      for (const svg of [now.svg, layout]) expect(svg).toContain(files[key + ".svg"]);
    }
    for (const svg of [previous.svg, now.svg, layout])
      expect(svg).toContain(
        `<image x="561" y="166" width="28" height="28" href="data:image/svg+xml;base64,${files[family + ".svg"]}`,
      );
    expect(now.svg).toContain(item + "1: Worn. " + place + ": Gusts.");
    expect(now.svg).not.toMatch(/Charged|Vacuum|Still|Ripe|Autumn|Pleated|Finale|Hidden|Unseen/);
    for (const text of [layout, now.alt, prompt]) {
      for (const word of [value, weather, "Still", "Worn", "Gusts"]) expect(text).toContain(word);
      expect(text).not.toMatch(/Hidden|Unseen/);
    }
    expect(prompt).not.toMatch(/Private|guest-x/);
    expect(now.view.since.states).toEqual([
      place + ": " + weather,
      "Private: Still",
      item + "1: Worn",
      place + ": Gusts",
    ]);
    expect(previous.svg).not.toContain(files[backdrop + ".svg"]);
    expect(previous.svg).toContain(files["place:room.svg"]);
  }
});

test("only backdrops can exceed the token limit", async () => {
  const large = Buffer.concat([samplePiece("background"), Buffer.alloc(300 * 1024, 32)]);
  const load = (key) =>
    parseLook({ ...ink, pieces: { ...ink.pieces, [key]: "large.svg" } }, async (path) =>
      path === "large.svg" ? large : samplePiece(path),
    );
  expect((await load("place:room@sky=clear")).pieces.get("place:room@sky=clear").bytes.length).toBe(
    large.length,
  );
  await expect(load("thing:room")).rejects.toThrow("262144");
});

const holder = { world: "river", holder: "guest" };
const signal = new AbortController().signal;
const turn = {
  ...answer,
  living: true,
  light: "ambient",
  inventory: [],
  look: {
    ...answer.look,
    name: "Dock",
    exits: [],
    entities: [{ id: "rope", name: "Rope", description: "A rope." }],
  },
  visibleFacts: [
    { subject: "here", fact: "weather", value: "wet", words: "Rain", senses: ["sight"] },
    { subject: "rope", fact: "tension", value: "tight", words: "Taut", senses: ["sight"] },
  ],
};

function recorded(readings, look, { board, bytes = Buffer.from("trainedAlgorithmicMedia") } = {}) {
  const calls = [];
  const reads = [];
  const prompts = [];
  const kept = [];
  const paintings = createPaintings({
    look,
    qualification: { model: board ? undefined : "reader" },
    shelf: {
      async read() {},
      async put(key) {
        calls.push("put");
        kept.push(key);
      },
    },
    factory: {
      makers: () => ({ reader: "reader", painter: "painter" }),
      countPainting() {},
      async make({ prompt }) {
        calls.push("paint");
        prompts.push(prompt);
        return {
          ok: true,
          value: { bytes, mediaType: "image/png" },
        };
      },
      async read(request) {
        calls.push("read");
        reads.push(request);
        prompts.push(request.prompt);
        const observation =
          board && reads.length === 1 ? board : { light: "daylight", pieces: readings.shift() };
        return { ok: true, value: request.decode(observation) };
      },
    },
  });
  return { prompts, kept, paintings, calls, reads };
}

const place = { kind: "place", words: "Lighthouse hall" };
const names = {
  thing: ["Beans", "Moonmarrow"],
  person: ["Ada", "Bo"],
  way: ["Chart gallery", "Oil store"],
};
const ids = ["first", "second"];
const icon = (color) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="${color}"/></svg>`,
  );

async function namedScene(kind, other = "blue") {
  const keys = kind === "way" ? ["sign.gallery", "sign.store"] : ids.map((id) => kind + ":" + id);
  const look = await parseLook(
    { ...ink, pieces: { ...ink.pieces, [keys[0]]: "red.svg", [keys[1]]: "other.svg" } },
    async (path) =>
      path === "red.svg"
        ? icon("red")
        : path === "other.svg"
          ? icon(other)
          : Buffer.from(files[path], "base64"),
  );
  const pair = names[kind].map((name, i) => ({ id: ids[i], name }));
  const current = {
    ...answer,
    light: "daylight",
    inventory: [],
    people: kind === "person" ? pair.map((p) => ({ ...p, kind: "inhabitant" })) : [],
    look: {
      ...answer.look,
      name: place.words,
      entities: kind === "thing" ? pair.map((p) => ({ ...p, description: p.name })) : [],
      exits: kind === "way" ? pair.map((p) => ({ name: p.id, to: p.id, destination: p.name })) : [],
    },
  };
  return { look, current };
}

async function paintPair(
  kind,
  samples,
  { alike = false, board, swapped = false, blank = false } = {},
) {
  const { look, current } = await namedScene(kind, blank ? "none" : alike ? "#ff0000" : "blue");
  const [left, right] = swapped ? names[kind].toReversed() : names[kind];
  const image = await sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="160">
    <text x="120" y="20">Lighthouse hall</text>
    <circle cx="100" cy="80" r="32" fill="red"/><circle cx="300" cy="80" r="32" fill="${alike ? "red" : "blue"}"/>
    <text x="60" y="140">${left}</text><text x="260" y="140">${right}</text></svg>`),
  )
    .png()
    .toBuffer();
  const bytes = Buffer.concat([image, Buffer.from("trainedAlgorithmicMedia")]);
  const pieces = [
    place,
    ...names[kind]
      .map((words, i) => ({ kind, words, ...(samples && { sample: samples[i] }) }))
      .reverse(),
  ];
  const { paintings, reads, calls } = recorded([pieces], look, { board, bytes });
  const result = await paintings.paint(holder, { asked: "look", answer: current }, signal);
  return { calls, reads, result, bytes };
}

test("exchanged names show the drawing for things, people and ways out", async () => {
  for (const kind of Object.keys(names)) {
    const wrong = await paintPair(kind, [1, 2], { swapped: true });
    expect(wrong.result).toMatchObject({ painted: false, why: "mismatch", type: "image/svg+xml" });
    expect(wrong.result.svg).toContain("<svg");
    expect(wrong.calls).toEqual(["paint", "read"]);
    const right = await paintPair(kind, [2, 1]);
    expect(right.result).toMatchObject({ painted: true, image: right.bytes.toString("base64") });
    expect(right.reads[0].prompt).toBe(wrong.reads[0].prompt);
    expect(right.reads[0].prompt).toContain('"sample"');
    expect(right.reads[0].prompt).not.toMatch(/first|second|red\.svg|other\.svg/);
    const strip = async ({ reads }) =>
      sharp(reads[0].picture.bytes)
        .extract({ left: 0, top: 160, width: 400, height: 128 })
        .raw()
        .toBuffer();
    const key = await strip(right);
    expect(key.equals(await strip(wrong))).toBe(true);
    // Left-to-right, the key shows blue then red, the opposite of the painting.
    expect([...key.subarray(48 * 4, 48 * 4 + 3)]).toEqual([0, 0, 255]);
    expect([...key.subarray(144 * 4, 144 * 4 + 3)]).toEqual([255, 0, 0]);
  }
});

test("invisible art takes zero beside a visible thing", async () => {
  const correct = await paintPair("thing", [1, 0], { blank: true });
  expect(correct.result.painted).toBe(true);
  const swapped = await paintPair("thing", [0, 1], { blank: true, swapped: true });
  expect(swapped.result.why).toBe("mismatch");
});

test("painter gets each way sign assignment", async () => {
  const { look, current } = await namedScene("way");
  const scene = paintingScene(current, thingIds);
  const signed = await paintRequest(scene, look);
  expect(signed.prompt).toContain('Draw "Chart gallery" with sign.gallery.');
  expect(signed.prompt).toContain('Draw "Oil store" with sign.store.');
  const mixed = await paintRequest({ ...scene, ways: ["Chart gallery", "up"] }, look);
  expect(mixed.prompt).toContain('Draw "Chart gallery" with sign.gallery.');
  expect(mixed.prompt).toContain('Draw "up" with a generic sign.');
});

test("backdrop lettering tolerates zero alongside keyed ways", () => {
  const pieces = [place, ...names.way.map((words, i) => ({ kind: "way", words, sample: i + 1 }))];
  const facts = { light: "daylight", pieces, backdropLettering: ["Harbour Stores"] };
  const check = (sample) =>
    compare(
      facts,
      decodeForm({
        light: "daylight",
        pieces: [...pieces, { kind: "way", words: "Harbour Stores", sample }],
      }),
    );
  expect(check(0)).toBe("match");
  expect(check(1)).toBe("mismatch");
});

test("uncertain or missing artwork cannot pass, identical rendered pieces can", async () => {
  expect((await paintPair("thing", ["cant-tell", 1])).result).toMatchObject({
    painted: false,
    why: "cant-tell",
  });
  expect((await paintPair("thing")).result).toMatchObject({ painted: false, why: "mismatch" });
  expect((await paintPair("thing", undefined, { alike: true })).result.painted).toBe(true);
});

test("qualification requires seeing the exchanged shape names before painting", async () => {
  const board = JSON.parse(art.readings.board);
  expect(board.pieces.slice(-2)).toEqual([
    { kind: "thing", words: "Circle", sample: 2 },
    { kind: "thing", words: "Square", sample: 1 },
  ]);
  const blind = structuredClone(board);
  for (const piece of blind.pieces) {
    if (piece.words === "Circle") piece.sample = 1;
    if (piece.words === "Square") piece.sample = 2;
  }
  const failure = await paintPair("thing", [2, 1], { board: blind });
  expect(failure.calls).toEqual(["read"]);
  // At the same inset the square fills its corner and the circle leaves it white.
  const boardImage = sharp(failure.reads[0].picture.bytes);
  const { data, info } = await boardImage.greyscale().raw().toBuffer({ resolveWithObject: true });
  expect([284, 320].map((y) => data[y * info.width + 204])).toEqual([0, 255]);
  expect(failure.result).toMatchObject({ painted: false, why: "unqualified" });
  const success = await paintPair("thing", [2, 1], { board });
  expect(success.calls).toEqual(["read", "paint", "read", "put"]);
  expect(success.result.painted).toBe(true);
});

test("one paint and one reading for a qualified reader", async () => {
  expect((await paintPair("thing", undefined, { alike: true })).calls).toEqual([
    "paint",
    "read",
    "put",
  ]);
});

test("the reader gets a vocabulary without assignments and must match every caption to its piece", async () => {
  const place = { kind: "place", words: "Dock", states: ["Rain"] };
  const rope = { kind: "thing", words: "Rope", states: ["Taut"] };
  const { paintings, prompts, kept } = recorded([
    [
      { ...place, states: ["Taut"] },
      { ...rope, states: ["Rain"] },
    ],
    [place, { kind: "thing", words: "Rope" }],
    [{ ...place, states: ["Rain", "Fog"] }, rope],
    [place, { ...rope, states: ["Loose"] }],
    [place, rope],
  ]);
  const { panels } = await paintings.strip(
    holder,
    { panels: [1, 2, 3, 4, 5].map((turnNumber) => ({ ...turn, turn: turnNumber })) },
    signal,
  );
  for (const panel of panels.slice(0, 4)) {
    expect(panel).toMatchObject({ painted: false, why: "mismatch" });
    expect(panel.svg).toContain("Dock: Rain");
    expect(panel.svg).toContain("Rope: Taut");
  }
  expect(panels[4].painted).toBe(true);
  expect(panels[4].alt).toContain("Dock: Rain Rope: Taut");
  expect(kept).toHaveLength(1);
  expect(prompts[0]).toContain('"Dock", with captions ["Rain"]');
  expect(prompts[0]).toContain('"Rope", with captions ["Taut"]');
  expect(prompts[1]).toContain('["Dock","Rain","Rope","Taut"]');
});

test("too many piece references or a reading too large for its form keeps the complete drawing", async () => {
  const entities = Array.from({ length: 16 }, (_, i) => ({
    id: `pot${i}`,
    name: `Pot ${i}`,
    description: "Clay.",
  }));
  const look = await parseLook(
    {
      ...ink,
      pieces: {
        ...ink.pieces,
        ...Object.fromEntries(entities.map(({ id }) => [`thing:${id}`, ink.pieces.thing])),
      },
    },
    async (path) => Buffer.from(files[path], "base64"),
  );
  const { paintings, prompts } = recorded([], look);
  const crowded = await paintings.paint(
    holder,
    { asked: "look", answer: { ...turn, look: { ...turn.look, entities } } },
    signal,
  );
  expect(crowded).toMatchObject({ painted: false, why: "overflow" });
  expect(crowded.alt).toContain("Pot 15");
  const report = recorded([]);
  const verbose = await report.paintings.paint(
    holder,
    {
      asked: "look",
      answer: {
        ...turn,
        visibleFacts: Array.from({ length: 40 }, (_, i) => ({
          ...turn.visibleFacts[0],
          fact: `sky${i}`,
          words: `${"雨".repeat(34)} ${i}`,
        })),
      },
    },
    signal,
  );
  expect(verbose).toMatchObject({ painted: false, why: "overflow" });
  expect(verbose.alt).toContain("雨 39");
  expect([...prompts, ...report.prompts]).toEqual([]);
});

async function authored(place, facts, extra, width = 640, captions, captionColours) {
  const keys = [...Object.keys(ink.pieces), ...extra];
  const raw = {
    ...ink,
    kind: "card",
    size: [width, 110],
    ...(captions !== undefined && { captions }),
    ...(captionColours && { captionColours }),
    places: { [place]: { short: place, sign: "sign.hall" } },
    facts,
    families: { first: "props" },
    pieces: Object.fromEntries(keys.map((key) => [key, key + ".svg"])),
  };
  const data = Object.fromEntries(
    keys.map((key) => [key + ".svg", samplePiece(key).toString("base64")]),
  );
  const parsed = await parseLook(raw, async (path) => Buffer.from(data[path], "base64"));
  return { pictures: createPictures(parsed, true), settings: pictureSettings(raw, data) };
}

function moment(place, name, visibleFacts) {
  return {
    ...answer,
    living: true,
    light: "ambient",
    inventory: [],
    people: [],
    look: {
      ...answer.look,
      spaceId: "room",
      name: place,
      exits: [],
      entities: [{ id: "first", name, description: name }],
    },
    visibleFacts,
  };
}

test("combined artwork covers only the facts actually drawn", async () => {
  for (const [place, item, a, x, b, y, winner] of [
    ["House", "Door", "surface", "Rusted", "lid", "Open", "thing:first@surface=Rusted@lid=Open"],
    ["Street", "Lamp", "power", "On", "cover", "Ice", "family:props@cover=Ice@power=On"],
    ["Garden", "Plant", "growth", "Ripe", "soil", "Wet", "family:props@growth=Ripe@soil=Wet"],
  ]) {
    const portrait = "person:guest-x@pose=Still@coat=Blue";
    const [light, sky] = place === "Street" ? ["Night", "Snow"] : ["Dim", "Rain"];
    const single = "place:room@light=" + light;
    const both = single + "@sky=" + sky;
    const keys = [
      winner,
      "thing:first@" + a + "=" + x,
      "thing@" + a + "=" + x + "@" + b + "=" + y,
      "person.visitor@pose=Still",
      portrait,
      single,
      "place:room@sky=" + sky,
    ];
    const facts = [a, b, "pose", "coat", "light", "sky", "wear"];
    const current = moment(place, item, [
      fact("first", b, y),
      fact("first", a, x),
      fact("first", "wear", "Old"),
      fact("here", "sky", sky),
      fact("here", "light", light),
      fact("guest-x", "coat", "Blue"),
      fact("guest-x", "pose", "Still"),
    ]);
    current.people = [{ id: "guest-x", name: "Guest", kind: "visitor" }];
    for (const backdrop of [both, single]) {
      const { pictures, settings } = await authored(
        place,
        facts,
        backdrop === both ? [...keys, both] : keys,
      );
      const pic = pictures.picture(current);
      const scene = paintingScene(current, settings);
      expect([scene.placePiece, scene.things[0].piece, scene.people[0].piece]).toEqual([
        backdrop,
        winner,
        portrait,
      ]);
      for (const key of [backdrop, winner, portrait])
        expect(pic.svg).toContain(samplePiece(key).toString("base64"));
      expect([...pic.svg.matchAll(/<title>(.*?)<\/title>/g)].map((m) => m[1])).toEqual([
        place,
        item + ": Old." + (backdrop === both ? "" : " " + place + ": " + sky + "."),
      ]);
      for (const word of [x, y, "Old", sky, light, "Blue", "Still"])
        expect(pic.alt).toContain(word);
    }
  }
});

test("single variants keep named bare pieces ahead of family art", async () => {
  const { pictures, settings } = await authored(
    "House",
    ["lid"],
    ["thing:first", "family:props@lid=Open"],
  );
  const current = moment("House", "Door", [fact("first", "lid", "Open")]);
  expect(paintingScene(current, settings).things[0].piece).toBe("thing:first");
  expect(pictures.picture(current).svg).toContain(samplePiece("thing:first").toString("base64"));
});

const lettering = (svg) => [...svg.matchAll(/<title>(.*?)<\/title>/g)].map((m) => m[1]);

test("the caption and description separate light, conditions and movement", async () => {
  const { pictures } = await authored("Cave", ["flame", "wax", "heat"], [], 1024);
  const current = {
    ...moment("Cave", "lantern", [
      fact("first", "flame", "It is burning."),
      fact("first", "wax", "Low"),
      fact("first", "heat", "Hot!!"),
    ]),
    lightWords: "by lantern light",
  };
  const before = { ...current, look: { ...current.look, name: "The Gullet", spaceId: "gullet" } };
  const { svg, alt } = pictures.picture(current, before);
  const facts =
    "By lantern light. Lantern: It is burning. Lantern: Low. Lantern: Hot! Since your last look: you came from The Gullet.";
  expect(lettering(svg).join(" ")).toBe("Cave " + facts);
  expect(alt).toBe(
    "You are in Cave. By lantern light. Ways out: none you can see. Here: lantern. You carry: nothing. With you: no one. Lantern: It is burning. Lantern: Low. Lantern: Hot! Since your last look: you came from The Gullet.",
  );
});

test("the look supplies contrasting ink and ground to the whole strip", async () => {
  const make = (ground, ink) => authored("Garden", ["soil"], [], 1024, true, { ground, ink });
  await expect(make("#ffffff", "#777777")).rejects.toThrow(/#ffffff.*#777777/);
  const current = moment("Garden", "Plant", [fact("first", "soil", "Wet")]);
  for (const [look, ground, ink] of [
    [await authored("Garden", ["soil"], [], 1024), "#ffffff", "#000000"],
    [await make("#fff4da", "#242020"), "#fff4da", "#242020"],
    [await make("#767676", "#ffffff"), "#767676", "#ffffff"],
  ]) {
    const { svg } = look.pictures.picture(current);
    expect(svg).toContain(`<rect y="110" width="1024" height="94" fill="${ground}"/>`);
    expect([...svg.matchAll(/<g data-x=[^>]*fill="(.*?)"/g)].map((m) => m[1])).toEqual([ink, ink]);
  }

  const { pictures } = await make("#242020", "#fff4da");
  const board = createPictures({
    ...pictures.look,
    kind: "board",
    tile: [256, 110],
    places: new Map([
      ...pictures.look.places,
      ["Gate", { short: "Gate", sign: "sign.hall", at: [160, 55] }],
    ]),
  });
  const exits = [{ name: "west", to: "gate", destination: "Gate" }];
  const { svg } = board.picture({ ...current, look: { ...current.look, exits } });
  expect(svg).toContain('fill="#fff4da"><title>Gate</title>');
  const pixel = await sharp(Buffer.from(svg))
    .extract({ left: 0, top: 110, width: 1, height: 1 })
    .removeAlpha()
    .raw()
    .toBuffer();
  expect([...pixel]).toEqual([36, 32, 32]);
});

test("ordinary lines use the card and long and wide words stay inside it", async () => {
  const { pictures } = await authored("Garden", ["soil"], [], 1024);
  for (const words of [
    "The soil is still damp from the rain and the beans will be ready to pick in a few days",
    "WIDE WORDS WITH MANY W AND M LETTERS ".repeat(3).trim(),
    "田".repeat(80),
    "Ａｚ".repeat(27),
    "W".repeat(120),
  ]) {
    const { svg } = pictures.picture(moment("Garden", "Plant", [fact("first", "soil", words)]));
    const [heading, ...lines] = lettering(svg);
    expect(heading).toBe("Garden");
    if (words.startsWith("Ａ")) {
      expect(lines).toEqual(["Plant:", words.slice(0, 34), words.slice(34) + "."]);
    }
    expect(lines.join("").replaceAll(" ", "")).toBe("Plant:" + words.replaceAll(" ", "") + ".");
    expect([...svg.matchAll(/data-size="(\d+)"/g)].map((m) => Number(m[1]))).toEqual(
      Array(lines.length + 1).fill(29),
    );
    const { data, info } = await sharp(Buffer.from(svg))
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    let right = 0;
    for (let y = 110; y < info.height; y++) {
      const row = data.subarray(y * 1024, (y + 1) * 1024);
      const last = row.findLastIndex((pixel) => pixel < 255);
      if (y >= 149 && y < 188) right = Math.max(right, last);
      expect(last).toBeLessThan(1023);
    }
    if (words.startsWith("The soil")) expect(right - 16).toBeGreaterThanOrEqual(0.75 * 992);
  }
});

test("footer geometry uses the card width below the name for one and forty states", async () => {
  for (const count of [1, 40]) {
    const facts = Array.from({ length: count }, (_, i) => "f" + i);
    const current = moment(
      "Garden",
      "Plant",
      facts.map((f) => fact("first", f, "Wet" + f)),
    );
    const rows = [];
    for (const width of [320, 640, 960, 1024, 1536, 2048]) {
      const { pictures } = await authored("Garden", facts, [], width);
      const { svg } = pictures.picture(current);
      const height = Number(svg.match(/<svg .*?height="(\d+)"/)[1]);
      const labels = [
        ...svg.matchAll(/<g data-x="(\d+)" data-y="(\d+)" [^>]*><title>(.*?)<\/title>/g),
      ];
      expect(labels[0][3]).toBe("Garden");
      expect(
        labels
          .slice(1)
          .map((m) => m[3])
          .join(" "),
      ).toBe(facts.map((f) => "Plant: Wet" + f + ".").join(" "));
      for (const [i, m] of labels.slice(1).entries()) {
        const size = Number(m[0].match(/data-size="(\d+)"/)[1]);
        expect(svg).toContain('opacity="0" style="user-select:text">' + m[3] + "</text>");
        expect(svg).not.toMatch(/<text (?![^>]*opacity="0")/u);
        expect((size * 390) / width).toBeGreaterThanOrEqual(11);
        expect(Number(m[2]) - Number(labels[i][2])).toBeGreaterThanOrEqual(size + 4);
        expect(Number(m[2]) + Math.ceil(size / 4)).toBeLessThan(height);
        expect(Number(m[1]) + Number(m[0].match(/data-width="([.\d]+)"/)[1])).toBeLessThanOrEqual(
          width - 16,
        );
      }
      rows.push(labels.length - 1);
    }
    expect(rows).toEqual(count === 40 ? [14, 9, 9, 9, 9, 8] : [1, 1, 1, 1, 1, 1]);
  }
});

test("hidden captions leave the card at its authored height and the description complete", async () => {
  const current = {
    ...moment("Garden", "Plant", [fact("first", "soil", "Wet")]),
    lightWords: "under a pale sky",
  };
  const before = { ...current, visibleFacts: [] };
  const { pictures } = await authored("Garden", ["soil"], [], 640, false);
  const { svg, alt } = pictures.picture(current, before);
  expect(svg).toContain('width="640" height="110" viewBox="0 0 640 110"');
  expect([...svg.matchAll(/<title>(.*?)<\/title>/g)].map((m) => m[1])).toEqual([]);
  expect(alt).toContain("Under a pale sky.");
  expect(alt).toContain("Plant: Wet");
  expect(alt).toContain("Since your last look:");
  const standard = await authored("Garden", ["soil"], []);
  expect(alt).toBe(standard.pictures.picture(current, before).alt);

  const fullBleed = createPictures({
    ...pictures.look,
    tile: [640, 110],
    slots: { ...pictures.look.slots, things: [[-200, 54]] },
  });
  const entities = [...current.look.entities, { id: "second", name: "Pot", description: "Clay." }];
  const crowded = fullBleed.picture({ ...current, look: { ...current.look, entities } });
  expect(crowded.svg).toContain('viewBox="0 0 640 110"');
  expect(
    [...crowded.svg.matchAll(/<g [^>]*data-y="(\d+)" [^>]*><title>(.*?)<\/title>/g)].map(
      ([, y, words]) => [Number(y), words],
    ),
  ).toEqual([[94, "+1"]]);
});

test("painter captions survive hiding the player strip", async () => {
  const current = moment("House", "Door", [
    fact("first", "lid", "Open"),
    fact("here", "sky", "Rain"),
  ]);
  const { pictures, settings } = await authored("House", ["lid", "sky"], ["thing:first@lid=Open"]);
  const scene = paintingScene(current, settings);
  const hidden = { ...pictures.look, captions: false };
  const layout = sceneLayout(scene, hidden);
  expect(layout).toContain("House: Rain Door: Open");
  expect(layout).toBe(sceneLayout(scene, pictures.look));
  const request = await paintRequest(scene, hidden);
  expect(request.prompt).toContain('with captions ["Open"]');
  expect(request.prompt).toContain('with captions ["Rain"]');
  expect(request).toEqual(await paintRequest(scene, pictures.look));
});

test("combined readback requires every depicted and fallback caption", async () => {
  const current = moment("House", "Door", [
    fact("first", "lid", "Open"),
    fact("first", "surface", "Rusted"),
    fact("here", "light", "Dim"),
    fact("here", "sky", "Rain"),
  ]);
  const form = [
    { kind: "place", words: "House", states: ["Dim", "Rain"] },
    { kind: "thing", words: "Door", states: ["Open", "Rusted"] },
  ];
  for (const keys of [[], ["thing:first@lid=Open@surface=Rusted", "place@light=Dim@sky=Rain"]]) {
    const { settings } = await authored("House", ["lid", "surface", "light", "sky"], keys);
    const expected = factsOf(paintingScene(current, settings));
    const check = (pieces) => compare(expected, decodeForm({ light: "daylight", pieces }));
    expect(check(form)).toBe("match");
    for (const word of ["Open", "Rusted", "Dim", "Rain"])
      expect(check(form.map((p) => ({ ...p, states: p.states.filter((s) => s !== word) })))).toBe(
        "mismatch",
      );
  }
});

test("the layout and signed backdrop enlarge the same corner and preserve only its signs", async () => {
  const raw = {
    ...ink,
    kind: "card",
    size: [400, 200],
    tile: [400, 200],
    token: [18, 18],
    places: { Harbour: { short: "Port", sign: "sign.hall" } },
    backdropLettering: { "place.daylight": ["Harbour Stores"], "place.dark": ["Night market"] },
  };
  const parsed = await parseLook(raw, async (path) => {
    const svg = (body) =>
      Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200">${body}</svg>`);
    if (path === ink.pieces["place.daylight"])
      return svg(
        '<rect width="400" height="200" fill="red"/><rect x="220" y="110" width="90" height="90" fill="blue"/>',
      );
    if (path === ink.pieces.thing)
      return Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18"><rect width="18" height="18" fill="lime"/></svg>',
      );
    return Buffer.from(files[path], "base64");
  });
  const scene = paintingScene(moment("Harbour", "Cart", []), {
    ...pictureSettings(raw, files),
    frame: [220, 110],
    spots: { first: [65, 55] },
  });
  const request = await paintRequest(scene, parsed);
  const facts = factsOf(scene);
  for (const prompt of [request.prompt, readRequest({}, facts).prompt]) {
    expect(prompt).toContain("Harbour Stores");
    expect(prompt).not.toContain("Night market");
  }
  for (const ref of [
    request.references[0],
    request.references.find((r) => r.label === "place.daylight"),
  ]) {
    const { data, info } = await sharp(ref.bytes)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([400, 200]);
    const pixel = (x, y) => [...data.subarray((400 * y + x) * 3, (400 * y + x) * 3 + 3)];
    expect(pixel(268, 100)).toEqual([0, 0, 255]);
    expect(pixel(278, 100)).toEqual([255, 0, 0]);
    expect(pixel(160, 160)).toEqual(ref.role === "layout" ? [0, 255, 0] : [0, 0, 255]);
    expect(pixel(167, 167)).toEqual([0, 0, 255]);
  }
  const pieces = [
    { kind: "place", words: "Harbour" },
    { kind: "thing", words: "Cart" },
  ];
  const check = (words) =>
    compare(facts, decodeForm({ light: "daylight", pieces: [...pieces, { kind: "way", words }] }));
  expect(check("Harbour Stores")).toBe("match");
  expect(check("Night market")).toBe("mismatch");
  expect(check("New sign")).toBe("mismatch");
});

test("only a selected place light caption takes precedence over the reader's light", () => {
  const current = moment("Bridge", "Compass", [
    fact("here", "light", "Dim"),
    fact("here", "sky", "Rain"),
  ]);
  for (const light of ["dark", "cant-tell"]) {
    for (const captions of [["light", "sky"], ["sky"]]) {
      const facts = factsOf(paintingScene(current, { facts: captions }));
      const pieces = [
        {
          kind: "place",
          words: "Bridge",
          states: captions.length === 2 ? ["Dim", "Rain"] : ["Rain"],
        },
        { kind: "thing", words: "Compass" },
      ];
      expect(compare(facts, decodeForm({ light, pieces }))).toBe(
        captions.length === 2 ? "match" : light === "dark" ? "mismatch" : "cant-tell",
      );
      expect(compare(facts, decodeForm({ light, pieces: "cant-tell" }))).toBe("cant-tell");
    }
  }
});
