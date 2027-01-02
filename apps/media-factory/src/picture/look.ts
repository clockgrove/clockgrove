// A world's look file: `picture/look.json` in the world's own directory, shared by planning and the factory.

import { readFile } from "node:fs/promises";
import { isAbsolute, join, normalize, sep } from "node:path";
import type { Font } from "fontkit";
import { pictureRules } from "../../../../infra/media-factory.js";
import { pictureFont, readPictureAsset } from "../../../../infra/picture-font.js";
import {
  isVoiceStyle,
  MAX_DELIVERY_CHARS,
  SPEECH_MODEL,
  STOCK_VOICES,
  type StockVoice,
} from "../radio/voices.js";
import { ConfigError } from "../settings.js";

export type LookKind = "board" | "map" | "card";
export type Point = readonly [number, number];
export type Size = readonly [number, number];

export interface LookPlace {
  /** Pixels on a map, cells on a board; a card has no position. */
  readonly at?: Point;
  readonly short: string;
  /** The key of the piece that is this place's sign. */
  readonly sign: string;
  /** What the painter must know of this place: the viewpoint, the backdrop, the light, what is never shown. */
  readonly brief?: string;
}

export interface Piece {
  readonly key: string;
  readonly path: string;
  readonly type: "image/png" | "image/svg+xml";
  readonly bytes: Uint8Array;
}

/** A sound the look file gives a fact. */
export interface LookSound {
  readonly key: string;
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** A place as the radio play hears it: its own sound, and what its floor is made of. */
export interface RadioPlace {
  readonly ambience?: string;
  readonly floor?: string;
}

/** A stock voice and how it delivers its lines, in plain words. */
export interface LookVoice extends StockVoice {
  readonly delivery?: string;
  /** What a line spoken in the dark adds to the delivery. */
  readonly dark?: string;
  readonly stopped?: string;
}

/** How a world sounds as a radio play. Voices are stock voices; sounds are set keys. */
export interface LookRadio {
  readonly narrator: LookVoice;
  /** A character's voice by the name the answer gives them. */
  readonly voices: ReadonlyMap<string, LookVoice>;
  /** The voice of anyone else, by kind. */
  readonly inhabitant: LookVoice;
  readonly visitor: LookVoice;
  readonly places: ReadonlyMap<string, RadioPlace>;
  /** What each thing is made of, by its id. */
  readonly things: ReadonlyMap<string, string>;
  /** The sound key of each standing sound, by the words it is heard as; else made from them. */
  readonly sounds: ReadonlyMap<string, string>;
  /** A null entry silences the act or way, including its usual fallback. */
  readonly acts: ReadonlyMap<string, ReadonlyMap<string, string | null>>;
  readonly ways: ReadonlyMap<string, string | null>;
}

export interface Look {
  readonly backdropLettering?: Readonly<Record<string, readonly string[]>>;
  readonly backdropLight?: Readonly<Record<string, string>>;
  readonly captionColours?: { readonly ground: string; readonly ink: string };
  readonly captions?: boolean;
  readonly facts?: readonly string[];
  readonly families?: Readonly<Record<string, string>>;
  readonly spots?: Readonly<Record<string, Point>>;
  readonly kind: LookKind;
  readonly style: string;
  readonly font?: Font;
  readonly size: Size;
  /** A board's cell in pixels. */
  readonly cell?: number;
  readonly tile: Size;
  readonly token: Size;
  readonly sign: Size;
  readonly places: ReadonlyMap<string, LookPlace>;
  readonly slots: {
    /** Relative to the current place's centre. */
    readonly you: Point;
    readonly things: readonly Point[];
    readonly people: readonly Point[];
    /** Absolute. */
    readonly carried: readonly Point[];
  };
  readonly pieces: ReadonlyMap<string, Piece>;
  /** Which sound stands for which fact; empty when the world sends no sound. */
  readonly sounds: ReadonlyMap<string, LookSound>;
  /** How the world sounds as a radio play; absent when the look file gives no `radio`. */
  readonly radio?: LookRadio;
}

/** The pieces every look file must give: the place by its light, a neighbour, and every token. */
export const REQUIRED_PIECES = [
  "place.daylight",
  "place.illuminated",
  "place.dark",
  "place.near",
  "you",
  "person.visitor",
  "person.inhabitant",
  "thing",
  "new",
] as const;

/** Decision: a painted piece is a small token or tile; a bigger one is a mistake, not art. */
export const MAX_PIECE_BYTES = 256 * 1024;
// Six MiB for 1536 × 1024 RGBA, plus encoding overhead.
export const MAX_BACKDROP_BYTES = 8 * 1024 * 1024;
/** Decision: the largest picture a chat message shows at full size. */
export const MAX_SIDE = 2048;

export const LOOK_FILE = "look.json";

/** The light beds a look file with any sound gives, so every clip has a ten-second bed. */
export const BED_SOUNDS = ["light.daylight", "light.illuminated", "light.dark"] as const;
/** The other facts a sound can stand for, besides `thing:<id>`. */
export const EFFECT_SOUNDS = ["person.visitor", "person.inhabitant", "new"] as const;
/** Decision: ten seconds of 24 kHz sound is far under 2 MiB in any format the mixer reads. */
export const MAX_SOUND_BYTES = 2 * 1024 * 1024;

// Free-form keys can contain player text. Use the reader's sorted position for those.
export function pieceField(key: string, index?: number) {
  return REQUIRED_PIECES.some((piece) => piece === key)
    ? `pieces.${key}`
    : index === undefined
      ? "pieces"
      : `pieces[${index}]`;
}
export function soundField(key: string, index: number) {
  return [...BED_SOUNDS, ...EFFECT_SOUNDS].some((sound) => sound === key)
    ? `sounds.${key}`
    : `sounds[${index}]`;
}

export class LookError extends ConfigError {}

const fail = (path: string, problem: string, file?: string): never => {
  const reason = `look.json ${path}: ${problem}`;
  throw new LookError(file === undefined ? reason : `${reason} ${JSON.stringify(file)}`, reason);
};

function object(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    fail(path, "must be an object");
  return value as Record<string, unknown>;
}

function text(value: unknown, path: string, max = 256): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max)
    fail(path, `must be text of 1 to ${max} characters`);
  return value as string;
}

function whole(value: unknown, path: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max)
    fail(path, `must be a whole number from ${min} to ${max}`);
  return value as number;
}

function pair(value: unknown, path: string, min: number, max: number): readonly [number, number] {
  if (!Array.isArray(value) || value.length !== 2) fail(path, "must be two whole numbers");
  const [x, y] = value as unknown[];
  return [whole(x, `${path}[0]`, min, max), whole(y, `${path}[1]`, min, max)];
}

function points(value: unknown, path: string, min: number, max: number): readonly Point[] {
  if (!Array.isArray(value) || value.length > 64) fail(path, "must be a list of up to 64 points");
  return (value as unknown[]).map((point, index) => pair(point, `${path}[${index}]`, min, max));
}

function exact(value: Record<string, unknown>, path: string, keys: readonly string[]): void {
  for (const key of Object.keys(value))
    if (!keys.includes(key))
      throw new LookError(
        `look.json ${path}.${key}: is not a look file field`,
        `look.json ${path || "root"}: unexpected field`,
      );
}

function inside(value: unknown, path: string): { path: string; clean: string } {
  const file = text(value, path);
  const clean = normalize(file);
  if (isAbsolute(file) || clean.startsWith("..") || clean.split(sep).includes(".."))
    fail(path, "must be a path inside the picture directory");
  return { path: file, clean };
}

function pieceType(path: string, bytes: Uint8Array, field: string): Piece["type"] {
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (path.endsWith(".png") && png.every((byte, index) => bytes[index] === byte))
    return "image/png";
  const head = new TextDecoder().decode(bytes.subarray(0, 256)).trimStart();
  if (path.endsWith(".svg") && (head.startsWith("<svg") || head.startsWith("<?xml")))
    return "image/svg+xml";
  return fail(field, "must be a PNG or SVG file named for its type", path);
}

/**
 * Reads `look.json` from a world's `picture/` directory and the pieces it names. Undefined when
 * the directory has no look file: that world gets the plain map.
 */
export async function readLook(directory: string): Promise<Look | undefined> {
  let source: string;
  try {
    source = await readFile(join(directory, LOOK_FILE), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return fail("", "is not JSON");
  }
  return parseLook(parsed, (path) => readPictureAsset(directory, path));
}

export async function parseLook(
  value: unknown,
  read: (path: string) => Promise<Uint8Array>,
): Promise<Look> {
  const root = object(value, "");
  exact(root, "", [
    "kind",
    "style",
    "font",
    "size",
    "cell",
    "tile",
    "token",
    "sign",
    "places",
    "slots",
    "captionColours",
    "captions",
    "facts",
    "families",
    "spots",
    "backdropLettering",
    "backdropLight",
    "pieces",
    "sounds",
    "radio",
  ]);
  const rules = pictureRules.safeParse(root);
  if (!rules.success) {
    const issue = rules.error.issues[0];
    const field = issue?.path[0];
    if (field === "captionColours" && issue?.code === "custom")
      throw new LookError(`look.json captionColours: ${issue.message}`);
    const path =
      typeof field === "string" && Object.hasOwn(pictureRules.shape, field) ? field : "rules";
    throw new LookError(`look.json ${path}: invalid picture rule`);
  }
  const { captionColours, captions, facts, families, spots, backdropLettering, backdropLight } =
    rules.data;
  const kind = root.kind;
  if (kind !== "board" && kind !== "map" && kind !== "card")
    fail("kind", "must be board, map or card");
  const lookKind = kind as LookKind;
  const style = text(root.style, "style", 2000);
  const face = await pictureFont(root.font, read).catch((error: Error) => {
    throw new LookError(error.message, "look.json font: invalid font file");
  });
  const size = pair(root.size, "size", 64, MAX_SIDE);
  const cell = lookKind === "board" ? whole(root.cell, "cell", 8, MAX_SIDE) : undefined;
  if (lookKind !== "board" && root.cell !== undefined) fail("cell", "is only for a board");
  const tile = pair(root.tile, "tile", 1, MAX_SIDE);
  const token = pair(root.token, "token", 1, MAX_SIDE);
  const sign = pair(root.sign, "sign", 1, MAX_SIDE);

  const pieceSource = object(root.pieces, "pieces");
  const pieces = new Map<string, Piece>();
  for (const [key, path] of Object.entries(pieceSource).sort(([a], [b]) => (a < b ? -1 : 1))) {
    text(key, `pieces key`, 128);
    const field = pieceField(key, pieces.size);
    const { path: file, clean } = inside(path, field);
    const bytes = new Uint8Array(
      await read(clean).catch(() => fail(field, "cannot read picture file", file)),
    );
    const limit = /^place[:@]|^place\.(daylight|illuminated|dark)$/.test(key)
      ? MAX_BACKDROP_BYTES
      : MAX_PIECE_BYTES;
    if (bytes.length === 0 || bytes.length > limit)
      fail(field, `must be 1 byte to ${limit} bytes`, file);
    pieces.set(key, { key, path: file, type: pieceType(file, bytes, field), bytes });
  }
  for (const key of REQUIRED_PIECES) if (!pieces.has(key)) fail(`pieces.${key}`, "is missing");

  const sounds = new Map<string, LookSound>();
  const soundSource = root.sounds === undefined ? {} : object(root.sounds, "sounds");
  for (const [key, path] of Object.entries(soundSource).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const known =
      (BED_SOUNDS as readonly string[]).includes(key) ||
      (EFFECT_SOUNDS as readonly string[]).includes(key) ||
      ((key.startsWith("thing:") || key.startsWith("place:")) &&
        key.length > 6 &&
        key.length <= 256);
    const field = soundField(key, sounds.size);
    if (!known) fail(field, "is not a fact a sound can stand for");
    const file = inside(path, field);
    const bytes = new Uint8Array(
      await read(file.clean).catch(() => fail(field, "cannot read sound file", file.path)),
    );
    if (bytes.length === 0 || bytes.length > MAX_SOUND_BYTES)
      fail(field, `must be 1 byte to ${MAX_SOUND_BYTES} bytes`, file.path);
    sounds.set(key, { key, path: file.path, bytes });
  }
  if (sounds.size > 0)
    for (const key of BED_SOUNDS) if (!sounds.has(key)) fail(`sounds.${key}`, "is missing");

  const placeSource = object(root.places, "places");
  const places = new Map<string, LookPlace>();
  for (const [name, entry] of Object.entries(placeSource)) {
    const path = `places[${places.size}]`;
    const place = object(entry, path);
    exact(place, path, ["at", "short", "sign", "brief"]);
    const signKey = text(place.sign, `${path}.sign`, 128);
    if (!pieces.has(signKey)) fail(`${path}.sign`, "names no piece");
    const max = cell === undefined ? MAX_SIDE : Math.floor(MAX_SIDE / cell);
    if (lookKind !== "card" && place.at === undefined) fail(`${path}.at`, "is missing");
    places.set(name, {
      ...(place.at === undefined ? {} : { at: pair(place.at, `${path}.at`, 0, max) }),
      short: text(place.short, `${path}.short`, 24),
      sign: signKey,
      ...(place.brief === undefined ? {} : { brief: text(place.brief, `${path}.brief`, 1500) }),
    });
  }
  if (places.size === 0) fail("places", "must name at least one place");

  const radio = root.radio === undefined ? undefined : parseRadio(root.radio);

  for (const [field, rule] of Object.entries({ backdropLettering, backdropLight }))
    for (const key of Object.keys(rule ?? {}))
      if (!pieces.has(key)) fail(field, "names no backdrop");
  const slotSource = object(root.slots, "slots");
  exact(slotSource, "slots", ["you", "things", "people", "carried"]);
  return {
    ...(captionColours && { captionColours }),
    ...(captions !== undefined && { captions }),
    facts,
    ...(families && { families }),
    ...(spots && { spots }),
    ...(backdropLettering && { backdropLettering }),
    ...(backdropLight && { backdropLight }),
    kind: lookKind,
    style,
    ...(face && { font: face.font }),
    size,
    ...(cell === undefined ? {} : { cell }),
    tile,
    token,
    sign,
    places,
    slots: {
      you: pair(slotSource.you, "slots.you", -MAX_SIDE, MAX_SIDE),
      things: points(slotSource.things, "slots.things", -MAX_SIDE, MAX_SIDE),
      people: points(slotSource.people, "slots.people", -MAX_SIDE, MAX_SIDE),
      carried: points(slotSource.carried, "slots.carried", 0, MAX_SIDE),
    },
    pieces,
    sounds,
    ...(radio === undefined ? {} : { radio }),
  };
}

const KEY = /^[a-z0-9][a-z0-9.:_-]{0,63}$/;

function stockChoices() {
  return Object.entries(STOCK_VOICES)
    .map(([model, { voices }]) => `${model}: ${Object.keys(voices).join(", ")}`)
    .join("; ");
}

/** A style's name, or a stock voice by its model with its delivery where the model takes one. */
function voice(value: unknown, path: string): LookVoice {
  if (isVoiceStyle(value)) return { model: SPEECH_MODEL, id: value };
  if (typeof value !== "object") {
    fail(
      path,
      `must be one of the voice styles of ${SPEECH_MODEL} by name or { "model", "voice" }. Stock voices: ${stockChoices()}`,
    );
  }
  const source = object(value, path);
  exact(source, path, ["model", "voice", "delivery", "dark", "stopped"]);
  const model = text(source.model, `${path}.model`);
  if (!Object.hasOwn(STOCK_VOICES, model))
    fail(
      `${path}.model`,
      `must be one of: ${Object.keys(STOCK_VOICES).join(", ")}. Stock voices: ${stockChoices()}`,
    );
  const { voices, takesDelivery } = STOCK_VOICES[model] as (typeof STOCK_VOICES)[string];
  const id = text(source.voice, `${path}.voice`);
  if (!Object.hasOwn(voices, id))
    fail(
      `${path}.voice`,
      `must be one of the stock voices of ${model}: ${Object.keys(voices).join(", ")}`,
    );
  const words = (field: "delivery" | "dark" | "stopped") => {
    if (source[field] === undefined) return {};
    if (!takesDelivery)
      fail(
        `${path}.${field}`,
        `can't be given, because ${model} takes no delivery; ${Object.keys(STOCK_VOICES)
          .filter((name) => STOCK_VOICES[name]?.takesDelivery)
          .join(", ")} does`,
      );
    return { [field]: text(source[field], `${path}.${field}`, MAX_DELIVERY_CHARS).trim() };
  };
  const parsed: LookVoice = {
    model,
    id,
    ...words("delivery"),
    ...words("dark"),
    ...words("stopped"),
  };
  if ([parsed.delivery, parsed.dark, parsed.stopped].filter(Boolean).join(", ").length > 1024)
    fail(path, "combined delivery exceeds the speech model limit of 1024 characters");
  return parsed;
}

function key(value: unknown, path: string): string {
  if (typeof value !== "string" || !KEY.test(value))
    fail(path, "must be a lowercase key of 1 to 64 letters, digits and . : _ -");
  return value as string;
}

function entries<T>(
  value: unknown,
  path: string,
  read: (entry: unknown, at: string) => T,
): ReadonlyMap<string, T> {
  const source = value === undefined ? {} : object(value, path);
  return new Map(
    Object.entries(source).map(([name, entry], index) => {
      text(name, `${path} key`, 256);
      return [name, read(entry, `${path}[${index}]`)];
    }),
  );
}

function effectKey(value: unknown, path: string): string | null {
  return value === null ? null : key(value, path);
}

function parseRadio(value: unknown): LookRadio {
  const radio = object(value, "radio");
  exact(radio, "radio", [
    "narrator",
    "voices",
    "inhabitant",
    "visitor",
    "places",
    "things",
    "sounds",
    "acts",
    "ways",
  ]);
  if (radio.acts !== undefined)
    exact(object(radio.acts, "radio.acts"), "radio.acts", [
      "pickup",
      "drop",
      "light",
      "extinguish",
      "put",
      "bar",
      "fasten",
      "unfasten",
      "force",
    ]);
  return {
    narrator: voice(radio.narrator, "radio.narrator"),
    voices: entries(radio.voices, "radio.voices", voice),
    inhabitant: voice(radio.inhabitant, "radio.inhabitant"),
    visitor: voice(radio.visitor, "radio.visitor"),
    places: entries(radio.places, "radio.places", (entry, at) => {
      const place = object(entry, at);
      exact(place, at, ["ambience", "floor"]);
      return {
        ...(place.ambience === undefined
          ? {}
          : { ambience: key(place.ambience, `${at}.ambience`) }),
        ...(place.floor === undefined ? {} : { floor: key(place.floor, `${at}.floor`) }),
      };
    }),
    things: entries(radio.things, "radio.things", key),
    acts: entries(radio.acts, "radio.acts", (value, path) => entries(value, path, effectKey)),
    ways: entries(radio.ways, "radio.ways", effectKey),
    sounds: entries(radio.sounds, "radio.sounds", key),
  };
}
