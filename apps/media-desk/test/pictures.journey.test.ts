import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { decodePrivateGameAnswer } from "@clockgrove/client";
import {
  createPaintings,
  createPictures,
  LookError,
  parseLook,
  readLook,
} from "@clockgrove/media-factory/picture/index.js";
import { XMLParser } from "fast-xml-parser";
import { describe, expect, it } from "vitest";
import { MediaDeskPictures } from "./media-pictures.js";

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
    if ("text" in node)
      out.push(["text", String((node.text as { "#text": unknown }[])[0]?.["#text"])]);
  }
  return out;
}

const hallThings = ["Keeper", "Larder", "Cistern", "Desk", "Chair", "Chest", "Glass"];

describe("pictures of what a visitor perceives", () => {
  it("reads a world's look file at the desk alone: kind, places, signs, short names, pieces, style", async () => {
    const look = await readLook(styleDir("ink"));
    expect(look?.kind).toBe("map");
    expect(look?.style).toMatch(/^Pen and ink/u);
    expect(look?.places.get("Chart gallery")).toEqual({
      at: [320, 100],
      short: "Charts",
      sign: "sign.gallery",
    });
    expect(look?.pieces.get("thing.lit")?.type).toBe("image/svg+xml");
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
    const [ada, laterAda, bo] = [ada0, ada2, bo1].map((answer) => decodePrivateGameAnswer(answer));
    if (!ada || !laterAda || !bo) throw new Error("no answers");
    for (const foreign of [bo, { ...bo, guestId: ada.guestId, gameId: "game-2" }]) {
      const sent: string[] = [];
      const client = new MediaDeskPictures({
        deskUrl: "http://desk.test",
        fetch: async (_url, init) => {
          sent.push(String(init?.body));
          return new Response("{}", { status: 503 });
        },
      });
      client.useSettings({ media: { picture: { allowed: true } }, mediaPass: "pass" } as never);
      await client.turn(ada, foreign).picture;
      await client.turn(laterAda, ada).picture;
      expect(sent.map((body) => JSON.parse(body).seen?.length)).toEqual([0, 9]);
      expect(sent.join()).not.toContain("visitor-object-9");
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
      desk: { makers: () => undefined } as Parameters<typeof createPaintings>[0]["desk"],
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
    expect(await carried(lit.svg)).toEqual([["thing.lit", 40, 390]]);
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
        expect(made.alt).toContain(shortNames[words as keyof typeof shortNames]);
      const plain = createPictures(undefined).picture(answer, before);
      if (typeof plain === "string") throw new Error(plain);
      for (const [, words] of await readBack(plain.svg))
        if (!String(words).startsWith("+")) expect(plain.alt).toContain(String(words));
    }
  });

  it("gives a world without a look file a plain labelled map that is true", async () => {
    const made = createPictures(undefined).picture(bo3, bo2);
    if (typeof made === "string") throw new Error(made);
    expect(await readBack(made.svg)).toEqual([
      ["text", "north to Chart"],
      ["text", "gallery"],
      ["text", "east to Oil"],
      ["text", "store"],
      ["text", "Lighthouse"],
      ["text", "hall"],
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
    expect(made.svg).toContain(`x2="530" y2="172"`);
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

const INK_HALL_SHA256 = "65ce3cb7557388aeb8b4b085a05fcb5fa261b8c4df4a04bd4511d93dc1c6f484";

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
  ["text", "Hall"],
  ["person.visitor", 336, 294],
  ["you", 304, 294],
  ["thing", 240, 250],
  ["thing", 272, 250],
  ["thing", 304, 250],
  ["thing", 336, 250],
  ["thing", 368, 250],
  ["thing", 400, 250],
  ["thing", 240, 290],
];
