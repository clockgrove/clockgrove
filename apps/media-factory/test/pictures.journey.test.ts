// test-tier: 0
// test-seconds: 1
// test-claim: A world's look file, read by the factory alone, lays out one record built from a visitor's own answers into the same SVG bytes every time; every piece read back is what the record holds, the alt text names every fact, a world without one gets a true plain map, and two styles differ only in style text and pieces.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { AnswerHistory, decodeTurnAnswer } from "@clockgrove/client";
import { paintingScene } from "@clockgrove/contracts";
import { notebookBoard } from "@clockgrove/media-factory/picture/board.js";
import {
  createPaintings,
  createPictures,
  LookError,
  parseLook,
  readLook,
} from "@clockgrove/media-factory/picture/index.js";
import { paintRequest } from "@clockgrove/media-factory/picture/paint.js";
import { XMLParser } from "fast-xml-parser";
import { create } from "fontkit";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { RADIO } from "./radio-fixtures.js";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const styleDir = (style: string) => here(`fixtures/pictures/${style}/picture`);
// Two visitors' answers from one shared lighthouse game: Bo listens and finds an axe Ada never
// perceives, takes the hammer and lights it; then Ada, who stayed, looks and goes north.
const answers = JSON.parse(await readFile(here("fixtures/pictures/answers.json"), "utf8")) as {
  ada: unknown[];
  bo: unknown[];
};
const [ada0, ada1, ada2] = answers.ada;
const [bo1, bo2, bo3] = answers.bo;

type Seen = [string, number, number] | ["text", string];

/** Reads the picture back with an XML parser: each image named by the piece file of its bytes. */
async function readBack(svg: string, style?: string): Promise<Seen[]> {
  const byHash = new Map<string, string>();
  if (style !== undefined) {
    const look = JSON.parse(await readFile(`${styleDir(style)}/look.json`, "utf8"));
    for (const [key, path] of Object.entries(look.pieces as Record<string, string>)) {
      const bytes = await readFile(`${styleDir(style)}/${path}`);
      byHash.set(createHash("sha256").update(bytes).digest("hex"), key);
    }
  }
  const parsed = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: "",
    parseAttributeValue: true,
  }).parse(svg) as { svg?: Record<string, unknown>[] }[];
  const out: Seen[] = [];
  for (const node of parsed.find((n) => n.svg)?.svg ?? []) {
    const at = node[":@"] as Record<string, number | string>;
    if ("image" in node) {
      const [, base64] = String(at.href).split(";base64,");
      const hash = createHash("sha256")
        .update(Buffer.from(base64 ?? "", "base64"))
        .digest("hex");
      const w = Number(at.width) / 2;
      const h = Number(at.height) / 2;
      out.push([byHash.get(hash) ?? "unknown", Number(at.x) + w, Number(at.y) + h]);
    }
    if ("g" in node && "data-size" in at) {
      const group = node.g as { title?: { "#text": unknown }[] }[];
      out.push(["text", String(group[0]?.title?.[0]?.["#text"])]);
    }
  }
  return out;
}

const hallThings = ["Keeper", "Larder", "Cistern", "Desk", "Chair", "Chest", "Glass"];

describe("pictures of what a visitor perceives", () => {
  it("sets player lettering with the pack face and bundled fallback outlines", async () => {
    const dir = styleDir("ink");
    const original = JSON.parse(await readFile(dir + "/look.json", "utf8"));
    const face = (name: string) => readFile(here("../src/picture/fonts/" + name + ".ttf"));
    const notebookFont = await face("NotoSansJP");
    const notebookLook = await parseLook({ ...original, font: "book.ttf" }, (path) =>
      path === "book.ttf" ? Promise.resolve(notebookFont) : readFile(dir + "/" + path),
    );
    const entry = {
      kind: "perceived",
      heard: true,
      eventId: "b",
      at: "2",
      about: [],
      text: "W".repeat(24),
    };
    const board = notebookBoard({ notebook: { version: 1, entries: [entry] } }, notebookLook);
    if (!board) throw Error("Expected notebook");
    // At 16 px, twenty 878-unit advances fit the 286 px note column.
    const lines = ["Notebook", "Heard", "W".repeat(20), "WWWW"];
    expect([...board.svg.matchAll(/<title>(.*?)<\/title>/gu)].map((m) => m[1])).toEqual(lines);
    const book = create(notebookFont);
    if ("fonts" in book) throw Error("Expected single face");
    expect([...board.svg.matchAll(/<path [^>]* d="([^"]+)"/gu)].map((m) => m[1])).toEqual(
      lines.flatMap((line) => book.layout(line).glyphs.map((glyph) => glyph.path.toSVG())),
    );
    const card = async (short: string, font?: string) => {
      const look = await parseLook(
        {
          ...original,
          kind: "card",
          size: [320, 420],
          ...(font && { font: font + ".ttf" }),
          places: { "Lighthouse hall": { short, sign: "sign.hall" } },
        },
        (path) =>
          path.endsWith(".ttf")
            ? readFile(here("../src/picture/fonts/" + path))
            : readFile(dir + "/" + path),
      );
      const picture = createPictures(look).picture(ada1);
      if (typeof picture === "string") throw Error(picture);
      expect(picture.svg).not.toMatch(/textLength|lengthAdjust/);
      expect(
        [...picture.svg.matchAll(/<text ([^>]*)>(.*?)<\/text>/gu)].map(([, attrs, text]) => {
          expect(attrs).toContain('opacity="0"');
          return text;
        }),
      ).toEqual([...picture.svg.matchAll(/<title>(.*?)<\/title>/gu)].map((m) => m[1]));
      return picture.svg;
    };
    const capitals = "W".repeat(24);
    for (const [font, count] of [
      ["Literata", 18],
      ["NotoSansJP", 23],
    ] as const) {
      const svg = await card(capitals, font);
      expect((await readBack(svg)).filter(([key]) => key === "text").slice(0, 2)).toEqual([
        ["text", capitals.slice(0, count)],
        ["text", capitals.slice(count)],
      ]);
      const pixels = await sharp(Buffer.from(svg))
        .extract({ left: 0, top: 420, width: 320, height: 36 })
        .greyscale()
        .raw()
        .toBuffer();
      for (let y = 0; y < 36; y++) {
        const row = pixels.subarray(y * 320, (y + 1) * 320);
        expect(row.findLastIndex((c) => c < 255)).toBeLessThan(304);
      }
      expect(pixels.some((c) => c < 255)).toBe(true);
    }
    for (const [name, chosen, expected] of [
      ["Hall", undefined, "Literata"],
      ["Ελένη", "NotoSansArabic", "Literata"],
      ["花子", "Literata", "NotoSansJP"],
      ["ليلى", "Literata", "NotoSansArabic"],
      ["אבשלום", "Literata", "NotoSansHebrew"],
      ["Անի", "Literata", "NotoSansArmenian"],
      ["შოთა", "Literata", "NotoSansGeorgian"],
      ["张伟", "Literata", "NotoSansSC"],
      ["한", "Literata", "NotoSansKR"],
      ["กาน", "Literata", "NotoSansThai"],
      ["अमित", "Literata", "NotoSansDevanagari"],
      ["😀", "Literata", "NotoEmoji"],
      ["𝕬𝖉𝖆", "Literata", "NotoSansMath"],
      ["𐌰𐌽𐌰", "Literata", "NotoSansGothic"],
      ["𞤀𞤣𞤢", "Literata", "NotoSansAdlam"],
      ["ប", "Literata", "Unifont"],
    ] as const) {
      const svg = await card(name, chosen);
      const font = create(await face(expected));
      if ("fonts" in font) throw Error(expected);
      const glyphs = font.layout(name).glyphs;
      expect(glyphs.every((g) => g.id !== 0 && g.path.commands.length > 0)).toBe(true);
      expect([...svg.matchAll(/<path transform="[^"]+" d="([^"]+)"/gu)].map((m) => m[1])).toEqual(
        glyphs.map((g) => g.path.toSVG()),
      );
    }
    const unknown = "\u{F0000}";
    const missing = await card(unknown);
    expect(missing).toContain(`>${unknown}</text>`);
    const unifont = create(await face("Unifont"));
    if ("fonts" in unifont) throw Error("Expected Unifont");
    expect(missing).toContain(`d="${unifont.glyphForCodePoint(0xfffd).path.toSVG()}"`);
    const arabic = create(await face("NotoSansArabic"));
    const latin = create(await face("Literata"));
    if ("fonts" in arabic || "fonts" in latin) throw Error("Expected single faces");
    for (const [name, left, right] of [
      ["ليلى الأحمد", arabic.layout("الأحمد"), arabic.layout("ليلى")],
      ["غرفة 12", latin.layout("12"), arabic.layout("غرفة")],
    ] as const) {
      const svg = await card(name);
      expect([...svg.matchAll(/<path transform="[^"]+" d="([^"]+)"/gu)].map((m) => m[1])).toEqual(
        [...left.glyphs, ...right.glyphs].map((g) => g.path.toSVG()),
      );
    }
  });

  it("reads a world's look file at the factory alone: kind, places, signs, short names, pieces, style", async () => {
    const look = await readLook(styleDir("ink"));
    expect(look?.kind).toBe("map");
    expect(look?.style).toMatch(/^Pen and ink/u);
    expect(look?.places.get("Chart gallery")).toEqual({
      at: [320, 100],
      short: "Charts",
      sign: "sign.gallery",
    });
    expect(look?.pieces.get("thing@lit=lit")?.type).toBe("image/svg+xml");
    expect(await readLook(here("fixtures/pictures"))).toBeUndefined();
    const json = JSON.parse(await readFile(`${styleDir("ink")}/look.json`, "utf8"));
    const read = (path: string) => readFile(`${styleDir("ink")}/${path}`);
    delete json.pieces.new;
    await expect(parseLook(json, read)).rejects.toThrow(LookError);
    await expect(
      parseLook({ ...json, pieces: { ...json.pieces, new: "../../answers.json" } }, read),
    ).rejects.toThrow("inside the picture directory");
  });

  it("builds one record from this visitor's answers only, and draws and describes only that", async () => {
    const pictures = createPictures(await readLook(styleDir("ink")));
    const made = pictures.picture(ada1, ada0);
    if (typeof made === "string") throw new Error(made);
    expect(made.view).toEqual({
      spaceId: "beacon.hall",
      place: "Lighthouse hall",
      light: "daylight",
      ways: [
        { exit: "north", to: "Chart gallery" },
        { exit: "east", to: "Oil store" },
      ],
      things: hallThings.map((name) => ({ id: expect.any(String), name })),
      carried: [],
      people: [{ id: "visitor-person-2", name: "Bo", kind: "visitor" }],
      since: {
        relit: [],
        taken: [],
        dropped: [],
        gained: [],
        appeared: [],
        gone: [{ id: "beacon.hammer", name: "Hammer" }],
        held: [],
        left: [],
        joined: [],
      },
    });
    // Bo found the axe in the same room; Ada never perceived it, so it is nowhere in hers.
    for (const planted of ["Axe", "visitor-object-9"]) {
      expect(JSON.stringify(made.view)).not.toContain(planted);
      expect(made.svg).not.toContain(planted);
      expect(made.alt).not.toContain(planted);
    }
    expect((await readBack(made.svg, "ink")).filter(([key]) => key === "thing")).toHaveLength(7);
    expect(pictures.picture(ada1, bo1)).toBe("invalid");
    expect(pictures.picture({ ...(ada1 as object), look: "elsewhere" })).toBe("invalid");

    // Another game's answer before says nothing of this one.
    expect(pictures.picture(ada1, { ...(ada0 as object), gameId: "game-2" })).toBe("invalid");

    const moved = pictures.picture(ada2, ada1, []);
    if (typeof moved === "string") throw new Error(moved);
    expect(moved.view.since).toEqual({
      moved: true,
      from: "Lighthouse hall",
      relit: [],
      taken: [],
      dropped: [],
      gained: [],
      appeared: [],
      gone: hallThings.map((name) => ({ id: expect.any(String), name })),
      held: [],
      left: [{ id: "visitor-person-2", name: "Bo" }],
      joined: [],
    });
    expect(moved.view.things).toEqual([{ id: "beacon.pilot", name: "Pilot", new: true }]);
  });

  it("never lets another visitor's or game's answer before into what this visitor is known to have seen", async () => {
    const [ada, laterAda, bo] = [ada0, ada2, bo1].map((answer) => decodeTurnAnswer(answer));
    if (!ada || !laterAda || !bo) throw new Error("no answers");
    for (const foreign of [bo, { ...bo, guestId: ada.guestId, gameId: "game-2" }]) {
      const history = new AnswerHistory();
      const seen = [history.add(ada, foreign), history.add(laterAda, ada)];
      expect(seen.map((ids) => ids?.length)).toEqual([0, 9]);
      expect(JSON.stringify(seen)).not.toContain("visitor-object-9");
    }
  });

  it("says what came as well as what went, and counts each as a change on a return", async () => {
    const pictures = createPictures(undefined);
    const alt = (answer: unknown, before: unknown) => {
      const made = pictures.picture(answer, before);
      if (typeof made === "string") throw new Error(made);
      return made.alt;
    };
    const paintings = createPaintings({
      factory: { makers: () => undefined } as Parameters<typeof createPaintings>[0]["factory"],
      look: undefined,
      shelf: { read: async () => undefined, put: async () => undefined },
    });
    const alone = { ...(ada1 as object), people: [] };
    for (const [answer, before, words] of [
      [bo2, bo1, "you took Hammer."],
      [bo1, bo2, "you put down Hammer."],
      [ada0, ada1, "now in view: Hammer."],
      [ada1, alone, "now with you: Bo."],
      [
        { ...(ada1 as object), inventory: (bo2 as { inventory: unknown }).inventory },
        ada1,
        "you now have Hammer.",
      ],
    ] as const) {
      expect(alt(answer, before)).toMatch(new RegExp(`Since your last look: ${words}$`, "u"));
      const back = await paintings.paint(
        { world: "world-1", holder: "member-1" },
        { answer, before, asked: "return" },
        new AbortController().signal,
      );
      // Eligible for a painting: only making, which is off here, stops it.
      expect(back).toMatchObject({ why: "off" });
    }
  });

  it("draws the same bytes for the same record, and every piece read back is what the record holds", async () => {
    const pictures = createPictures(await readLook(styleDir("ink")));
    const first = pictures.picture(ada1, ada0);
    const again = createPictures(await readLook(styleDir("ink"))).picture(ada1, ada0);
    if (typeof first === "string" || typeof again === "string") throw new Error("no picture");
    expect(again.svg).toBe(first.svg);
    expect(createHash("sha256").update(first.svg).digest("hex")).toBe(INK_HALL_SHA256);
    expect(await readBack(first.svg, "ink")).toEqual(ADA_IN_THE_HALL);

    const took = pictures.picture(bo2, bo1);
    const lit = pictures.picture(bo3, bo2);
    if (typeof took === "string" || typeof lit === "string") throw new Error("no picture");
    const carried = async (svg: string) =>
      (await readBack(svg, "ink")).filter(
        (seen) => typeof seen[2] === "number" && seen[2] < 400 && seen[2] > 370,
      );
    // Bo took the hammer from in front of them: it is not new to Bo.
    expect(await carried(took.svg)).toEqual([["thing", 40, 390]]);
    expect(await carried(lit.svg)).toEqual([["thing@lit=lit", 40, 390]]);
    expect((await readBack(took.svg, "ink")).filter(([key]) => key === "thing")).toHaveLength(9);
  });

  it("names in the alt text every fact the picture shows", async () => {
    const pictures = createPictures(await readLook(styleDir("ink")));
    const cases = [
      [
        ada1,
        ada0,
        [
          "Lighthouse hall",
          "in daylight",
          "north to Chart gallery",
          "east to Oil store",
          "Bo (visitor)",
          ...hallThings,
          "no longer in view: Hammer",
        ],
      ],
      [bo2, bo1, ["You carry: Hammer (not lit).", "you took Hammer", "Axe", "Ada (visitor)"]],
      [bo3, bo2, ["You carry: Hammer (lit)", "Hammer is now lit"]],
    ] as const;
    for (const [answer, before, facts] of cases) {
      const made = pictures.picture(answer, before);
      if (typeof made === "string") throw new Error(made);
      for (const fact of facts) expect(made.alt).toContain(fact);
      // Every short name drawn stands for a place the alt text names.
      const shortNames = { Hall: "Lighthouse hall", Charts: "Chart gallery", Oil: "Oil store" };
      for (const [, words] of (await readBack(made.svg, "ink")).filter(([key]) => key === "text"))
        expect(made.alt).toContain(shortNames[words as keyof typeof shortNames] ?? String(words));
      const plain = createPictures(undefined).picture(answer, before);
      if (typeof plain === "string") throw new Error(plain);
      for (const [, words] of await readBack(plain.svg))
        if (!String(words).startsWith("+")) expect(plain.alt).toContain(String(words));
    }
  });

  it("names only perceived light in a living picture and its painting request", async () => {
    const answer = decodeTurnAnswer(bo3);
    if (!answer.look.ok) throw new Error("Expected the hall");
    const source = { ...answer.inventory[0]!, name: "EmberGlass", article: "the" };
    for (const [inventory, entities, words] of [
      [[source], [], "by the light of the EmberGlass"],
      [[], [{ ...source, name: "OpalFlame", article: "an" }], "by the light of an OpalFlame"],
      [[{ ...source, lit: false }], [], "in the light"],
    ] as const) {
      const turn = decodeTurnAnswer({
        ...answer,
        living: true,
        light: "illuminated",
        inventory,
        look: { ...answer.look, entities },
      });
      const made = createPictures(undefined).picture(turn);
      if (typeof made === "string") throw new Error(made);
      expect(made.alt).toContain(
        `You are in Lighthouse hall. ${words[0]!.toUpperCase()}${words.slice(1)}.`,
      );
      const scene = paintingScene(turn)!;
      expect(scene.light).toBe("illuminated");
      const { prompt } = await paintRequest(scene, undefined);
      expect(prompt.split("\n")[0]).toBe(`Paint this one moment of a game, ${words}.`);
      if (entities.length)
        expect(prompt).toContain(
          'labelled "OpalFlame", lit (show flame or glow), with captions ["lit"]',
        );
      else expect(prompt).not.toContain("labelled");
    }
  });

  it("carries visible states into the picture and its changes without naming visitors to the painter", async () => {
    const visitor = { id: "guest-3", name: "Etta", kind: "visitor" };
    const state = {
      subject: visitor.id,
      fact: "wetness",
      value: "soaked",
      words: "They are soaked.",
      senses: ["sight"],
    };
    const water = {
      subject: "here",
      fact: "water",
      value: "deep",
      words: "There is deep water.",
      senses: ["sight"],
    };
    const turn = decodeTurnAnswer({
      ...decodeTurnAnswer(bo3),
      living: true,
      light: "ambient",
      lightWords: "under a pale sky",
      people: [visitor],
      visibleFacts: [state],
    });
    const picture = createPictures(undefined).picture(turn, { ...turn, visibleFacts: [water] });
    if (typeof picture === "string") throw new Error(picture);
    expect(picture.view.visibleFacts).toEqual([state]);
    expect(picture.view.since?.states).toEqual([
      "Etta: They are soaked.",
      "no longer visible at Lighthouse hall: There is deep water.",
    ]);
    expect(picture.alt).toContain("You are in Lighthouse hall. Under a pale sky.");
    expect(picture.svg).toContain("Etta: They are soaked.");
    const scene = paintingScene(turn)!;
    expect(scene.people).toEqual([
      { name: "visitor", kind: "visitor", states: ["They are soaked."] },
    ]);
    const { prompt } = await paintRequest(scene, undefined);
    expect(prompt).toContain('named "visitor", with captions ["They are soaked."]');
    expect(prompt).not.toMatch(/guest-3|Etta|deep water/);
  });

  it("gives a world without a look file a plain labelled map that is true", async () => {
    const made = createPictures(undefined).picture(bo3, bo2);
    if (typeof made === "string") throw new Error(made);
    expect(await readBack(made.svg)).toEqual([
      ["text", "north to Chart gallery"],
      ["text", "east to Oil store"],
      ["text", "Lighthouse hall"],
      ["text", "in daylight"],
      ["text", "Keeper"],
      ["text", "Larder"],
      ["text", "Cistern"],
      ["text", "Desk"],
      ["text", "+4 more"],
      ["text", "You carry: Hammer (lit)"],
      ["text", "With you: Ada (visitor)"],
      ["text", "Since your last look: Hammer is now lit"],
    ]);
    expect(made.svg).toContain(`x2="320" y2="38"`);
    expect(made.svg).toContain(`x2="530" y2="162"`);
  });

  it("swaps the style by the look file's style text and pieces alone", async () => {
    const [ink, chalk] = await Promise.all(
      ["ink", "chalk"].map(async (style) =>
        JSON.parse(await readFile(`${styleDir(style)}/look.json`, "utf8")),
      ),
    );
    expect(ink.style).not.toBe(chalk.style);
    expect({ ...ink, style: "" }).toEqual({ ...chalk, style: "" });
    for (const path of Object.values(ink.pieces as Record<string, string>))
      expect(await readFile(`${styleDir("ink")}/${path}`)).not.toEqual(
        await readFile(`${styleDir("chalk")}/${path}`),
      );
    const inked = createPictures(await readLook(styleDir("ink"))).picture(ada1, ada0);
    const chalked = createPictures(await readLook(styleDir("chalk"))).picture(ada1, ada0);
    if (typeof inked === "string" || typeof chalked === "string") throw new Error("no picture");
    expect(chalked.view).toEqual(inked.view);
    expect(chalked.alt).toBe(inked.alt);
    expect(chalked.svg).not.toBe(inked.svg);
    expect(await readBack(chalked.svg, "chalk")).toEqual(ADA_IN_THE_HALL);
  });
});

const INK_HALL_SHA256 = "1e21d07787b856e77ed578fdc05c3e95eaf74a4539e7c36e249daf1881831456";

/** Ada in the hall after Bo took the hammer: the two neighbours, the hall, Bo, Ada, 7 things. */
const ADA_IN_THE_HALL: Seen[] = [
  ["place.near", 320, 100],
  ["sign.gallery", 320, 45],
  ["text", "Charts"],
  ["place.near", 530, 270],
  ["sign.store", 530, 215],
  ["text", "Oil"],
  ["place.daylight", 320, 270],
  ["sign.hall", 320, 215],
  ["person.visitor", 336, 294],
  ["you", 304, 294],
  ["thing", 240, 250],
  ["thing", 272, 250],
  ["thing", 304, 250],
  ["thing", 336, 250],
  ["thing", 368, 250],
  ["thing", 400, 250],
  ["thing", 240, 290],
  ["text", "Hall"],
];
async function lookWith(radio: unknown) {
  const dir = styleDir("ink");
  const look = JSON.parse(await readFile(dir + "/look.json", "utf8"));
  return parseLook({ ...look, radio }, (path) => readFile(dir + "/" + path));
}
const GEMINI = "google/gemini-3.8-flash-tts";
const FIRE = "a weathered storyteller by a fire, low and dry";
const DARK = "quiet and close, unhurried, slightly wary";
const CHARON = { model: GEMINI, voice: "Charon", delivery: FIRE, dark: DARK };
it("refuses any voice that is no stock voice, and a delivery its model takes none of, saying why", async () => {
  const choices =
    "deepgram/aura-2: luna, thalia, orion, apollo; google/gemini-3.8-flash-tts: Charon, Kore, Puck, Zephyr";
  const styles = `must be one of the voice styles of deepgram/aura-2 by name or { "model", "voice" }. Stock voices: ${choices}`;
  const none = `can't be given, because deepgram/aura-2 takes no delivery; ${GEMINI} does`;
  const tts = { model: "deepgram/aura-2", voice: "luna" };
  for (const [narrator, why] of [
    ["unavailable", `: ${styles}`],
    ["Charon", `: ${styles}`],
    [{ sample: "mara.wav" }, ".sample: is not a look file field"],
    [{ ...CHARON, sample: "mara.wav" }, ".sample: is not a look file field"],
    [
      { model: "elevenlabs/clone", voice: "Mara" },
      `.model: must be one of: deepgram/aura-2, ${GEMINI}. Stock voices: ${choices}`,
    ],
    [
      { ...CHARON, voice: "voice_clone_1" },
      `.voice: must be one of the stock voices of ${GEMINI}: Charon, Kore, Puck, Zephyr`,
    ],
    [{ ...tts, delivery: FIRE }, `.delivery: ${none}`],
    [{ ...tts, dark: DARK }, `.dark: ${none}`],
    [{ ...CHARON, delivery: " " }, ".delivery: must be text of 1 to 500 characters"],
  ])
    await expect(lookWith({ ...RADIO, narrator })).rejects.toThrow(
      new Error(`look.json radio.narrator${why}`),
    );
});
