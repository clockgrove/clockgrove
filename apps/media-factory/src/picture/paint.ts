// What a painting is asked for and how it is checked. The facts come from the record alone and go
// in the prompt; the look file's style goes apart from them; the references are the drawn picture of
// this moment and the look file's pieces. A second model reads the painting into a form that code
// compares with the facts, and only an exact match passes.
import type { PrivateGameAnswer } from "@clockgrove/client";
import sharp from "sharp";
import type { MakeReference, MakeRequest, ReadRequest } from "../ports.js";
import { draw } from "./draw.js";
import type { Look } from "./look.js";
import type { Light, SeenThing, View } from "./view.js";

export type PieceKind = "place" | "way" | "thing" | "carried" | "person" | "gauge";
const KINDS: readonly PieceKind[] = ["place", "way", "thing", "carried", "person", "gauge"];
const LIGHTS: readonly Light[] = ["daylight", "lantern", "dark"];

/** One piece as it is painted: its words lettered on it, a count or amount, a light's state. */
export interface PaintPiece {
  readonly kind: PieceKind;
  readonly words: string;
  readonly number?: number;
  readonly lit?: boolean;
  /** Only for a thing in or on another: the words of what holds it. */
  readonly holder?: string;
}

/** The facts of one moment, in one order: what a painting must show and nothing else. */
export interface Facts {
  readonly light: Light;
  readonly pieces: readonly PaintPiece[];
}

/** What the reader saw. `cantTell`: some field was answered "can't tell", which fails it. */
export interface Form {
  readonly light: Light;
  readonly pieces: readonly PaintPiece[];
  readonly cantTell: boolean;
}

/** Decision: a sign or name is lettered on a piece; longer than this is no name to paint. */
export const MAX_PAINTED_WORDS = 64;
/** Decision: a form of a busy place, every piece in a line of JSON, and the reader's thinking (about 4,000) stay under this. */
export const READ_TOKENS = 8192;
export const CANT_TELL = "cant-tell";

export const tidy = (words: string) => words.normalize("NFC").trim();
const order = (pieces: readonly PaintPiece[]) =>
  [...pieces].sort((a, b) => {
    const [x, y] = [JSON.stringify(canonical(a)), JSON.stringify(canonical(b))];
    return x < y ? -1 : x > y ? 1 : 0;
  });
const canonical = (piece: PaintPiece): PaintPiece => ({
  kind: piece.kind,
  words: tidy(piece.words),
  ...(piece.number === undefined ? {} : { number: piece.number }),
  ...(piece.lit === undefined ? {} : { lit: piece.lit }),
  ...(piece.holder === undefined ? {} : { holder: tidy(piece.holder) }),
});

export function words(text: string): string {
  const tidied = tidy(text);
  if (tidied === "" || tidied.length > MAX_PAINTED_WORDS)
    throw new Error("A painted name is 1 to 64 characters");
  return tidied;
}

/** Things that share a name, state and holder are painted once, with their count as a number. */
function grouped(kind: PieceKind, things: readonly Pick<SeenThing, "name" | "lit" | "holder">[]) {
  const counts = new Map<string, { piece: PaintPiece; count: number }>();
  for (const thing of things) {
    const piece: PaintPiece = {
      kind,
      words: words(thing.name),
      ...(thing.lit === undefined ? {} : { lit: thing.lit }),
      ...(thing.holder === undefined ? {} : { holder: words(thing.holder.name) }),
    };
    const key = JSON.stringify(piece);
    const seen = counts.get(key);
    if (seen === undefined) counts.set(key, { piece, count: 1 });
    else seen.count += 1;
  }
  return [...counts.values()].map(({ piece, count }) =>
    count > 1 ? { ...piece, number: count } : piece,
  );
}

/** The facts of the record, with the light's amount left from the answer it came from. */
export function factsOf(view: View, answer: PrivateGameAnswer): Facts {
  const pieces: PaintPiece[] = [
    { kind: "place", words: words(view.place) },
    ...view.ways.map((way) => ({ kind: "way" as const, words: words(way.to ?? way.exit) })),
    ...grouped("thing", view.things),
    ...grouped("carried", view.carried),
    ...grouped("person", view.people),
  ];
  if (answer.lightLeft !== undefined)
    pieces.push({
      kind: "gauge",
      words: words(answer.lightLeft.name),
      number: answer.lightLeft.left,
    });
  return { light: view.light, pieces: order(pieces) };
}

const LIGHT_WORDS: Record<Light, string> = {
  daylight: "in daylight",
  lantern: "by lantern light",
  dark: "in the dark",
};
const KIND_WORDS: Record<PieceKind, string> = {
  place: "the place, its sign reading",
  way: "a way out, its sign reading",
  thing: "a thing here, labelled",
  carried: "a thing the player carries, labelled",
  person: "a person, named",
  gauge: "a gauge on the light, labelled",
};

function line(piece: PaintPiece): string {
  const state =
    piece.lit === undefined
      ? ""
      : piece.lit
        ? ", a light, burning"
        : ", a light, not burning, with no flame and no glow";
  const number =
    piece.number === undefined
      ? ""
      : piece.kind === "gauge"
        ? `, showing the number ${piece.number}`
        : `, painted once with the number ${piece.number} beside it`;
  const holder = piece.holder === undefined ? "" : `, in or on the piece "${piece.holder}"`;
  return `- ${KIND_WORDS[piece.kind]} "${piece.words}"${state}${holder}${number}`;
}

/** The prompt holds the facts and nothing of the style. */
export function factsPrompt(facts: Facts): string {
  return [
    `Paint this one moment of a game, ${LIGHT_WORDS[facts.light]}.`,
    "Show every piece listed and nothing else: no other thing, person, sign, word or number.",
    "Letter each piece's words on or beside it, spelling and capitals exactly as written. The quotation marks in this list only show where the words start and end. Never paint them.",
    "Letter the place's sign alone at the top edge, larger than the rest. Give each way out's sign an arrow. Give no other sign an arrow.",
    ...(facts.pieces.some(({ kind }) => kind === "carried" || kind === "gauge")
      ? [
          "Paint what the player carries, and the gauge, in a band along the bottom edge, apart from the scene. Paint nothing else in the band.",
        ]
      : []),
    "Where a piece has a number, paint the piece once and the number in digits.",
    "Paint a piece that is in or on another touching it, so what holds it is plain; paint no other piece in or on another.",
    "Keep the places of the layout reference, and draw each piece as its piece reference shows it.",
    "Pieces:",
    ...facts.pieces.map(line),
  ].join("\n");
}

/** The painter takes 16 references, and the drawn layout is one. The layout shows every piece. */
export const MAX_PIECES = 15;

export async function png(media: { readonly bytes: Uint8Array; readonly type: string }) {
  if (media.type === "image/png") return media.bytes;
  return new Uint8Array(await sharp(Buffer.from(media.bytes)).png().toBuffer());
}

/** The look file's pieces this record draws with: the moment's own, never another painting. */
function piecesFor(view: View, look: Look): string[] {
  const keys = new Set<string>([`place.${view.light}`, "you"]);
  if (view.ways.length > 0) keys.add("place.near");
  for (const person of view.people) keys.add(`person.${person.kind}`);
  for (const thing of [...view.things, ...view.carried])
    keys.add(
      look.pieces.has(`thing:${thing.id}`)
        ? `thing:${thing.id}`
        : thing.lit
          ? "thing.lit"
          : "thing",
    );
  for (const place of [view.place, ...view.ways.flatMap((way) => (way.to ? [way.to] : []))]) {
    const sign = look.places.get(place)?.sign;
    if (sign !== undefined) keys.add(sign);
  }
  return [...keys].filter((key) => look.pieces.has(key)).sort();
}

/**
 * The painting request: the facts in `prompt`, the look file's style in `style`, and as references
 * the drawn picture of this moment (`layout`) and the look file's pieces (`piece`).
 */
export async function paintRequest(
  view: View,
  facts: Facts,
  look: Look | undefined,
): Promise<MakeRequest> {
  const layout: MakeReference = {
    role: "layout",
    label: "the drawn picture of this moment",
    mediaType: "image/png",
    bytes: await png({ bytes: new TextEncoder().encode(draw(view, look)), type: "image/svg+xml" }),
  };
  const pieces: MakeReference[] = [];
  for (const key of look === undefined ? [] : piecesFor(view, look).slice(0, MAX_PIECES)) {
    const piece = look?.pieces.get(key);
    if (piece !== undefined)
      pieces.push({ role: "piece", label: key, mediaType: "image/png", bytes: await png(piece) });
  }
  return {
    kind: "image",
    prompt: factsPrompt(facts),
    ...(look === undefined ? {} : { style: look.style }),
    references: [layout, ...pieces],
  };
}

const READ_PROMPT = [
  "Read this picture into JSON, and answer only with that JSON:",
  '{"light": "daylight" | "lantern" | "dark" | "cant-tell", "pieces": [piece, …] | "nothing" | "cant-tell"}',
  'Each piece: {"kind": "place" | "way" | "thing" | "carried" | "person" | "gauge" | "cant-tell", "words": the words lettered on it exactly as written, or "cant-tell", "number": the number painted with it, if any, or "cant-tell", "lit": true or false for a light, or "cant-tell", "holder": the words lettered on the piece it is in or on, or "cant-tell"}.',
  "A place is where the picture is, its sign alone at the top edge; a way is a way out, its sign with an arrow to where it leads; a thing lies here; a carried thing is in the band along the bottom edge; a person is anyone but the player; a gauge shows how much a light has left.",
  'List every piece you see once. Leave out number and lit where the picture shows none, and holder unless the piece touches the labelled piece that holds it. Standing in front of it or near it is not enough. Answer "nothing" for pieces when there are none, and "cant-tell" for anything you can\'t read for certain. Never guess.',
].join("\n");

function field<T>(value: unknown, allowed: readonly T[], path: string): T | typeof CANT_TELL {
  if (value === CANT_TELL || allowed.includes(value as T)) return value as T | typeof CANT_TELL;
  throw new Error(`The form's ${path} is not one it allows`);
}

/** Turns the reader's JSON into a form; anything outside the form throws, and is read again. */
export function decodeForm(value: unknown): Form {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("The form is an object");
  const { light, pieces } = value as Record<string, unknown>;
  let cantTell = false;
  const read = field(light, LIGHTS, "light");
  if (read === CANT_TELL) cantTell = true;
  const list: PaintPiece[] = [];
  if (pieces === CANT_TELL) cantTell = true;
  else if (pieces !== "nothing") {
    if (!Array.isArray(pieces)) throw new Error("The form's pieces are a list");
    for (const entry of pieces) {
      if (typeof entry !== "object" || entry === null) throw new Error("A piece is an object");
      const { kind, words, number, lit, holder, ...rest } = entry as Record<string, unknown>;
      if (Object.keys(rest).length > 0) throw new Error("A piece has only its own fields");
      const k = field(kind, KINDS, "kind");
      if (k === CANT_TELL || [words, number, lit, holder].includes(CANT_TELL)) {
        cantTell = true;
        continue;
      }
      if (typeof words !== "string") throw new Error("A piece's words are text");
      if (number !== undefined && !Number.isSafeInteger(number)) throw new Error("A whole number");
      if (lit !== undefined && typeof lit !== "boolean") throw new Error("Lit is true or false");
      if (holder !== undefined && typeof holder !== "string")
        throw new Error("A piece's holder is text");
      list.push({
        kind: k,
        words,
        ...(number === undefined ? {} : { number: number as number }),
        ...(lit === undefined ? {} : { lit }),
        ...(holder === undefined ? {} : { holder }),
      });
    }
  }
  return { light: read === CANT_TELL ? "dark" : read, pieces: order(list), cantTell };
}

/** The reading request for a painting, or for the fact board the reader is first tried on. */
export function readRequest(picture: {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
}): ReadRequest<Form> {
  return { picture, prompt: READ_PROMPT, maxOutputTokens: READ_TOKENS, decode: decodeForm };
}

export type Verdict = "match" | "mismatch" | "cant-tell";

/** Code, not a model, decides: the form must hold exactly the facts, no piece more or less. */
export function compare(facts: Facts, form: Form | null): Verdict {
  if (form === null) return "mismatch";
  if (form.cantTell) return "cant-tell";
  const want = JSON.stringify({ light: facts.light, pieces: order(facts.pieces).map(canonical) });
  const got = JSON.stringify({ light: form.light, pieces: order(form.pieces).map(canonical) });
  return want === got ? "match" : "mismatch";
}

const escapeXml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/**
 * The facts of the board the reader is tried on: fixed by the factory, never a caller's, short enough
 * that every row fits, and with a count, a gauge, a light's state and a held thing among them.
 */
export const BOARD_FACTS: Facts = {
  light: "lantern",
  pieces: [
    { kind: "place", words: "Long cave" },
    { kind: "way", words: "Bat hall" },
    { kind: "thing", words: "Coin", number: 2 },
    { kind: "thing", words: "Rope" },
    { kind: "thing", words: "Chest" },
    { kind: "thing", words: "Key", holder: "Chest" },
    { kind: "carried", words: "Lantern", lit: true },
    { kind: "gauge", words: "Lantern", number: 7 },
  ],
};

/**
 * A board drawn by code where the truth is known: each piece's kind, words, number, state and
 * holder in a plain row. The reader must read it exactly before the factory trusts it with a painting.
 */
export async function factBoard(
  facts: Facts = BOARD_FACTS,
): Promise<{ bytes: Uint8Array; mediaType: string }> {
  const rows = [
    `light: ${facts.light}`,
    ...facts.pieces.map((piece) => {
      const state = piece.lit === undefined ? "" : piece.lit ? " (lit)" : " (not lit)";
      const number = piece.number === undefined ? "" : ` ${piece.number}`;
      const holder = piece.holder === undefined ? "" : ` (in or on ${piece.holder})`;
      return `${piece.kind}: ${piece.words}${number}${state}${holder}`;
    }),
  ];
  const height = 40 + rows.length * 36;
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="768" height="${height}" viewBox="0 0 768 ${height}">`,
    `<rect width="768" height="${height}" fill="#ffffff"/>`,
    ...rows.map(
      (row, index) =>
        `<text x="24" y="${48 + index * 36}" font-family="sans-serif" font-size="24" fill="#000000">${escapeXml(row)}</text>`,
    ),
    "</svg>",
  ].join("");
  return {
    bytes: await png({ bytes: new TextEncoder().encode(svg), type: "image/svg+xml" }),
    mediaType: "image/png",
  };
}
