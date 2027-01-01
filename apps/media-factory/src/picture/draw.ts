// Draws the record as SVG. The bytes depend only on the record and the look file's pieces, so the
// same record always gives the same picture (docs/adr/2026-12-23-media-factory-svg-pictures.md).
import { captionChangesText, captionSentence, visibleLines } from "@clockgrove/client";
import {
  CLOSE_UP_SHARE,
  type PaintingScene,
  pictureSelector,
  pictureShows,
  pictureStates,
} from "@clockgrove/contracts";
import { changes, changesIn, LIGHT, person, seen } from "./alt.js";
import { type Look, LookError, type Piece, type Point, pieceField } from "./look.js";
import { lightCategory, type SeenPerson, type SeenThing, type View } from "./view.js";

const xmlText = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

/** Internal render inputs. Keep source files out of serialized answers. */
export const embedded = Symbol("embedded");
export interface Drawing {
  readonly svg: string;
  readonly [embedded]?: ReadonlySet<Piece> | undefined;
}

export interface DrawnFrame extends Drawing {
  readonly alt: string;
}

export function drawing(build: (used: Set<Piece>) => string): Drawing {
  const used = new Set<Piece>();
  return { svg: build(used), [embedded]: used };
}

export function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

export function svg(width: number, height: number, body: readonly string[]): string {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
    ...body,
    "</svg>",
    "",
  ].join("\n");
}

export function label(
  x: number,
  y: number,
  words: string,
  anchor = "middle",
  size = 14,
  ink = "#000000",
): string {
  return `<text x="${x}" y="${y}" font-family="sans-serif" font-size="${size}" text-anchor="${anchor}" fill="${ink}">${xmlText(words)}</text>`;
}

function stateLines(view: View, scene?: PaintingScene): string[] {
  if (!scene) return visibleLines(view);
  const lines = (name: string, states?: readonly string[]) =>
    (states ?? []).map((words) => `${name}: ${words}`);
  return [
    ...lines(scene.place, scene.states),
    ...scene.things.flatMap(({ states }, index) => lines(view.things[index]!.name, states)),
    ...scene.people.flatMap(({ name, states }) => lines(name, states)),
  ];
}

/** Draws with the world's look file, or undefined when the current place is not in it. */
function styled(
  view: View,
  look: Look,
  captionChanges: boolean,
  scene?: PaintingScene,
  backdropOnly = false,
  used?: Set<Piece>,
): string | undefined {
  const here = look.places.get(view.place);
  if (here === undefined) return undefined;
  const [width, height] = look.size;
  const centre = (at: Point | undefined): Point => {
    if (look.kind === "card" || at === undefined) return [width >> 1, height >> 1];
    if (look.cell === undefined) return at;
    return [at[0] * look.cell + (look.cell >> 1), at[1] * look.cell + (look.cell >> 1)];
  };
  const image = (piece: Piece, [x, y]: Point, [w, h]: readonly [number, number]) =>
    `<image x="${x - (w >> 1)}" y="${y - (h >> 1)}" width="${w}" height="${h}" href="data:${piece.type};base64,${base64(piece.bytes)}"/>`;
  const piece = (key: string) => {
    const found = look.pieces.get(key);
    if (found === undefined) throw new LookError(`look.json ${pieceField(key)}: missing piece`);
    used?.add(found);
    return found;
  };
  const body: string[] = [];
  // Both references use the same viewport. Captions remain below it at their usual size.
  const crop = () => {
    if (!scene?.frame) return;
    const [x, y] = scene.frame;
    body.unshift(
      `<svg width="${width}" height="${height}" viewBox="${x} ${y} ${width * CLOSE_UP_SHARE} ${height * CLOSE_UP_SHARE}" overflow="hidden">`,
    );
    body.push("</svg>");
  };
  // Without a strip the canvas cannot grow, so keep annotations over the artwork.
  const overlay: string[] | undefined = !scene && look.captions === false ? [] : undefined;
  const { ground, ink } = look.captionColours ?? { ground: "#ffffff", ink: "#000000" };
  const stripAnnotations: string[] = [];
  let bottomLabel = height;
  const annotation = (x: number, y: number, words: string, anchor = "middle") => {
    if (overlay) {
      overlay.push(label(x, Math.min(y, height - EDGE), words, anchor));
      return;
    }
    // Keep the whole glyph on one ground, including the descenders.
    if (!scene && y > height - 4) {
      y = Math.max(y, height + EDGE);
      stripAnnotations.push(label(x, y, words, anchor, 14, ink));
    } else {
      body.push(label(x, y, words, anchor));
    }
    bottomLabel = Math.max(bottomLabel, y + EDGE);
  };
  const place = (name: string, at: Point, key: string) => {
    const entry = look.places.get(name);
    if (entry === undefined) return;
    body.push(image(piece(key), at, look.tile));
    if (backdropOnly) return;
    body.push(image(piece(entry.sign), [at[0], at[1] - (look.tile[1] >> 1)], look.sign));
    if (!scene && !overlay && name !== view.place)
      annotation(at[0], at[1] + (look.tile[1] >> 1) + 16, entry.short);
  };
  const at = centre(here.at);
  if (look.kind !== "card") {
    const near = [...new Set(view.ways.flatMap(({ to }) => (to === undefined ? [] : [to])))].filter(
      (name) => name !== view.place && look.places.has(name),
    );
    for (const name of near) {
      const [x, y] = centre(look.places.get(name)?.at);
      body.push(
        `<line x1="${at[0]}" y1="${at[1]}" x2="${x}" y2="${y}" stroke="#000000" stroke-width="2"/>`,
      );
    }
    for (const name of near) place(name, centre(look.places.get(name)?.at), "place.near");
  }
  const select = pictureSelector(new Set(look.pieces.keys()));
  // Only called for a tile or token that actually gets a slot.
  const drawn = new Map<string, string>();
  const art = (kind: SeenPerson["kind"] | "thing" | "place", id: string, lit?: boolean) => {
    const subject = kind === "place" ? "here" : id;
    const key = select(
      kind,
      id,
      pictureStates(
        (view.visibleFacts ?? []).filter((reading) => reading.subject === subject),
        lit,
      ),
      kind !== "place" && look.families && Object.hasOwn(look.families, id)
        ? look.families[id]
        : undefined,
      lightCategory(view.light),
    );
    drawn.set(subject, key);
    return key;
  };
  const backdrop = scene?.placePiece ?? art("place", view.spaceId ?? "");
  place(view.place, at, backdrop);
  if (backdropOnly) {
    crop();
    return svg(width, height, body);
  }
  // Every person and thing in the place, with how far down the picture it stands.
  const standing: { depth: number; images: string[] }[] = [];
  const token = (key: string, slot: Point, isNew: boolean | undefined, depth = slot[1]) => {
    const images = [image(piece(key), slot, look.token)];
    if (isNew)
      images.push(
        image(
          piece("new"),
          [slot[0] + (look.token[0] >> 1), slot[1] - (look.token[1] >> 1)],
          look.token,
        ),
      );
    standing.push({ depth, images });
  };
  const relative = ([dx, dy]: Point): Point => [at[0] + dx, at[1] + dy];
  const thingKey = (entry: SeenThing) =>
    scene ? scene.things[Number(entry.id)]!.piece : art("thing", entry.id, entry.lit);
  const row = <T extends { new?: true | undefined }>(
    entries: readonly T[],
    slots: readonly Point[],
    key: (entry: T, index: number) => string,
    unseen = 0,
    overflow = slots.at(-1),
  ) => {
    entries.slice(0, slots.length).forEach((entry, index) => {
      token(key(entry, index), slots[index] as Point, entry.new);
    });
    const more = Math.max(0, entries.length - slots.length) + unseen;
    if (more > 0 && overflow !== undefined)
      annotation(overflow[0] + look.token[0], overflow[1] + 5, `+${more}`, "start");
  };
  const entries = [...view.things, ...view.carried];
  const fixed = new Map<SeenThing, Point>();
  for (const entry of view.things) {
    const spot = scene
      ? scene.things[Number(entry.id)]!.spot
      : look.spots && Object.hasOwn(look.spots, entry.id)
        ? look.spots[entry.id]
        : undefined;
    if (spot) fixed.set(entry, relative(spot));
  }
  const occupied = [...fixed.values()];
  // A group handle can name both loose and held things across the two rows. Prefer loose holders.
  const holders = new Map<string, SeenThing>();
  for (const entry of [...entries.filter((e) => !e.holder), ...entries.filter((e) => e.holder)])
    if (!holders.has(entry.id)) holders.set(entry.id, entry);
  /** The thing at the bottom of an entry's holders. */
  const bottom = (entry: SeenThing): SeenThing => {
    const passed = new Set([entry]);
    for (let at = entry; ; ) {
      if (fixed.has(at)) return at;
      const holder = at.holder && holders.get(at.holder.id);
      // Holders under one group's handle can lead back to themselves.
      if (holder === undefined || passed.has(holder)) return at;
      passed.add(holder);
      at = holder;
    }
  };
  const roots = new Map(entries.map((entry) => [entry, bottom(entry)]));
  /**
   * A row of things: a held thing sits on the token of the thing at the bottom of its holders,
   * stacked by half a token; one whose bottom holder has no slot counts among those that do not fit.
   */
  const things = (listed: readonly SeenThing[], slots: readonly Point[]) => {
    const own = listed.filter((entry) => roots.get(entry) === entry);
    const at = new Map<SeenThing, Point>();
    const loose = own.filter((entry) => !fixed.has(entry));
    for (const entry of own) {
      const point = fixed.get(entry);
      if (!point) continue;
      at.set(entry, point);
      token(thingKey(entry), point, entry.new);
    }
    const available = slots.filter(
      ([x, y]) =>
        !occupied.some(
          ([fx, fy]) => Math.abs(x - fx) < look.token[0] && Math.abs(y - fy) < look.token[1],
        ),
    );
    loose.slice(0, available.length).forEach((entry, index) => at.set(entry, available[index]!));
    const held = entries.filter((entry) => {
      const root = roots.get(entry)!;
      return root !== entry && own.includes(root);
    });
    const unseen = held.filter((entry) => !at.has(roots.get(entry)!)).length;
    // The holders first, so a held thing is drawn over its holder.
    row(loose, available, thingKey, unseen, available.at(-1) ?? slots.at(-1));
    const stacked = new Map<SeenThing, number>();
    for (const entry of held) {
      const root = roots.get(entry)!;
      const base = at.get(root);
      if (base === undefined) continue;
      const height = (stacked.get(root) ?? 0) + 1;
      stacked.set(root, height);
      const [x, y] = base;
      token(thingKey(entry), [x, y - (look.token[1] >> 1) * height], entry.new, y);
    }
  };
  // A person with a spot stands there. Everyone else takes the row's slots in order.
  const people = view.people.map((person, index) => {
    const painted = scene?.people[index];
    const spot = scene
      ? painted!.spot
      : look.spots && Object.hasOwn(look.spots, person.id)
        ? look.spots[person.id]
        : undefined;
    const key = () =>
      scene ? (painted!.piece ?? `person.${person.kind}`) : art(person.kind, person.id);
    return { spot, key, new: person.new };
  });
  for (const { spot, key, new: isNew } of people) if (spot) token(key(), relative(spot), isNew);
  row(
    people.filter(({ spot }) => !spot),
    look.slots.people.map(relative),
    ({ key }) => key(),
  );
  if (!scene) token("you", relative(look.slots.you), false);
  things(view.things, look.slots.things.map(relative));
  // Where the look places people, whoever stands lower in the picture is nearer and is drawn later.
  if (people.some(({ spot }) => spot)) standing.sort((a, b) => a.depth - b.depth);
  const light =
    look.backdropLight && Object.hasOwn(look.backdropLight, backdrop)
      ? look.backdropLight[backdrop]
      : undefined;
  if (light) {
    const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(light.slice(at, at + 2), 16) / 255);
    body.push(
      `<filter id="light" filterUnits="userSpaceOnUse" x="0" y="0" width="${width}" height="${height}" color-interpolation-filters="sRGB"><feColorMatrix values="${r} 0 0 0 0 0 ${g} 0 0 0 0 0 ${b} 0 0 0 0 0 1 0"/></filter>`,
      `<g filter="url(#light)">`,
    );
  }
  body.push(...standing.splice(0).flatMap(({ images }) => images));
  if (light) body.push("</g>");
  // What the visitor carries is held up to the viewer, not in the place's light.
  things(view.carried, look.slots.carried);
  body.push(...standing.flatMap(({ images }) => images));
  crop();
  if (overlay) return svg(width, height, [...body, ...overlay]);
  const shown = (subject: string, reading: { fact: string; value: string }) =>
    pictureShows(drawn.get(subject) ?? "", reading);
  const readings = view.visibleFacts ?? [];
  const covered = readings.filter((s) => shown(s.subject, s));
  const shownLines = new Set(visibleLines({ ...view, visibleFacts: covered }));
  const shownLight = covered.some((s) => s.subject === "here" && s.fact === "light");
  const litShown = (entry: Pick<SeenThing, "id" | "lit">) =>
    shown(entry.id, { fact: "lit", value: entry.lit ? "lit" : "unlit" });
  const captions =
    captionChanges && view.since
      ? changesIn(
          {
            ...view.since,
            states: (view.since.states ?? []).filter((line) => !shownLines.has(line)),
            relit: view.since.relit.filter((change) => !litShown(change)),
          },
          view.light,
          view.lightWords,
        )
      : [];
  const details = [
    ...(!scene && view.lightWords && !shownLight ? [view.lightWords] : []),
    ...stateLines({ ...view, visibleFacts: readings.filter((s) => !shown(s.subject, s)) }, scene),
    ...entries
      .filter(
        (entry) =>
          entry.lit !== undefined &&
          !litShown(entry) &&
          !view.visibleFacts?.some((s) => s.subject === entry.id && s.fact === "lit"),
      )
      .map(seen),
  ];
  if (scene) {
    // Painting references retain their full caption layout and recipe.
    if (!details.length) return svg(width, bottomLabel, body);
    const lines = lined(details.join(" "), width - 2 * EDGE, 14);
    body.push(...block(lines, EDGE, height, "start"));
    return svg(width, height + blockHeight(lines), body);
  }
  const sentences = details.map(captionSentence);
  if (captions.length) sentences.push(captionChangesText(captions));
  // #3588: 11pt across a 390pt screen, retaining the minimum for small cards.
  const size = Math.max(14, Math.ceil((width * 11) / 390));
  const gap = Math.ceil(size / 3);
  const labels = [];
  for (const paragraph of [here.short, sentences.join(" ")]) {
    for (const { text, length } of captionLines(paragraph, width - 2 * EDGE, size)) {
      bottomLabel += size + gap;
      labels.push(
        `<text x="${EDGE}" y="${bottomLabel}" font-family="monospace" font-size="${size}" textLength="${length}" lengthAdjust="spacingAndGlyphs" fill="${ink}">${xmlText(text)}</text>`,
      );
    }
  }
  const total = bottomLabel + Math.max(EDGE, gap);
  body.push(
    `<rect y="${height}" width="${width}" height="${total - height}" fill="${ground}"/>`,
    ...stripAnnotations,
    ...labels,
  );
  return svg(width, total, body);
}

// A fixed pitch just above the usual 0.60em leaves room in rasterizers that
// ignore textLength. Reserve two cells for full-width Latin, non-Latin and emoji clusters.
function captionLines(words: string, width: number, size: number) {
  const pitch = size * 0.625;
  const room = Math.floor(width / pitch);
  const lines: { text: string; length: number }[] = [];
  const segments = new Intl.Segmenter("en", { granularity: "grapheme" });
  let text = "";
  let cells = 0;
  const flush = () => {
    if (text) lines.push({ text, length: cells * pitch });
    text = "";
    cells = 0;
  };
  for (const word of words.split(/\s+/u)) {
    if (!word) continue;
    const letters = Array.from(segments.segment(word), ({ segment }) => ({
      segment,
      width: /^(?![Ａ-Ｚａ-ｚ])[\p{Script=Latin}\x20-\x7e]\p{M}*$/u.test(segment) ? 1 : 2,
    }));
    const count = letters.reduce((sum, letter) => sum + letter.width, 0);
    if (text && cells + 1 + count > room) flush();
    if (text) {
      text += " ";
      cells++;
    }
    for (const letter of letters) {
      if (cells + letter.width > room) flush();
      text += letter.segment;
      cells += letter.width;
    }
  }
  flush();
  return lines;
}

const WIDTH = 640;
const EDGE = 16;
const GAP = 40;
const WAY_WIDTH = 180;
const PLACE_WIDTH = 200;
const HERE_LINES = 5;

/**
 * Decision: a character is drawn at most one em wide when it is ASCII and two otherwise, so a line
 * measured this way fits whatever sans-serif font draws it.
 */
function ems(text: string): number {
  let width = 0;
  for (const character of text) width += (character.codePointAt(0) ?? 0) < 0x80 ? 1 : 2;
  return width;
}

/** The words in lines no wider than `width` at `size`, a word broken only when it alone is wider. */
export function wrap(words: string, width: number, size: number): string[] {
  const room = Math.max(2, Math.floor(width / size));
  const lines: string[] = [];
  let line = "";
  for (const word of words.split(" ")) {
    let rest = word;
    while (ems(rest) > room) {
      let cut = "";
      for (const character of rest) {
        if (ems(cut + character) > room) break;
        cut += character;
      }
      if (line !== "") lines.push(line);
      line = "";
      lines.push(cut);
      rest = rest.slice(cut.length);
    }
    if (rest === "") continue;
    const joined = line === "" ? rest : `${line} ${rest}`;
    if (ems(joined) <= room) line = joined;
    else {
      lines.push(line);
      line = rest;
    }
  }
  if (line !== "" || lines.length === 0) lines.push(line);
  return lines;
}

type Line = readonly [words: string, size: number];

const lined = (words: string, width: number, size: number): Line[] =>
  wrap(words, width, size).map((part) => [part, size]);
const blockHeight = (lines: readonly Line[]) =>
  lines.reduce((height, [, size]) => height + size + 4, 8);

/** Lines of text from `top` down, each baseline below the last. */
function block(lines: readonly Line[], x: number, top: number, anchor = "middle"): string[] {
  let y = top + 6;
  return lines.map(([words, size]) => {
    y += size;
    const text = label(x, y, words, anchor, size);
    y += 4;
    return text;
  });
}

/** Where a way out sits on the plain map, by its compass name: a column's centre and a row. */
const SPOTS: readonly (readonly [string, readonly [number, 0 | 1 | 2]])[] = [
  ["north", [320, 0]],
  ["northeast", [530, 0]],
  ["east", [530, 1]],
  ["southeast", [530, 2]],
  ["south", [320, 2]],
  ["southwest", [110, 2]],
  ["west", [110, 1]],
  ["northwest", [110, 0]],
];
const ALSO: Record<string, string> = { up: "northeast", down: "southwest" };
const wayWords = ({ exit, to }: View["ways"][number]) =>
  to === undefined ? exit : `${exit} to ${to}`;

/**
 * The plain labelled map: the place, its light, its ways out, what is here and carried. Every text
 * is wrapped to the room it has and the boxes and picture grow to hold it, so none reaches an edge.
 */
export function plainMap(view: View, sceneOnly = false, scene?: PaintingScene): string {
  const free = new Map(SPOTS);
  const placed: [Line[], readonly [number, 0 | 1 | 2]][] = [];
  const rest: View["ways"][number][] = [];
  const wayLines = (way: View["ways"][number]) => lined(wayWords(way), WAY_WIDTH - 12, 12);
  for (const way of view.ways) {
    const spot = free.get(way.exit) ?? free.get(ALSO[way.exit] ?? "");
    const key = free.has(way.exit) ? way.exit : ALSO[way.exit];
    if (spot === undefined || key === undefined) {
      rest.push(way);
      continue;
    }
    free.delete(key);
    placed.push([wayLines(way), spot]);
  }
  for (const way of rest) {
    const next = free.entries().next();
    if (next.done) break;
    free.delete(next.value[0]);
    placed.push([wayLines(way), next.value[1]]);
  }
  const hidden = view.ways.length - placed.length;
  // When not all fit, the held things come first, and those past the box get a line each below.
  const full = view.things.length > HERE_LINES;
  const held = view.things.filter((entry) => entry.holder);
  const here = full ? [...held, ...view.things.filter((entry) => !entry.holder)] : view.things;
  const shown = full ? here.slice(0, HERE_LINES - 1) : here;
  const below = here.slice(shown.length).filter((entry) => entry.holder || entry.lit !== undefined);
  const more = here.length - shown.length - below.length;
  const inner = PLACE_WIDTH - 12;
  const lighting = view.lightWords ?? LIGHT[view.light];
  const place: Line[] = [
    ...lined(view.place, inner, 16),
    ...(lighting ? lined(lighting, inner, 12) : []),
    ...shown.flatMap((entry) => lined(seen(entry), inner, 12)),
    ...(more > 0 ? lined(`+${more} more`, inner, 12) : []),
  ];
  const rows = [0, 1, 2].map((row) =>
    Math.max(
      44,
      row === 1 ? blockHeight(place) : 0,
      ...placed.filter(([, [, at]]) => at === row).map(([lines]) => blockHeight(lines)),
    ),
  ) as [number, number, number];
  const tops = [EDGE, EDGE + rows[0] + GAP, EDGE + rows[0] + rows[1] + 2 * GAP] as const;
  const middle = (row: 0 | 1 | 2) => tops[row] + (rows[row] >> 1);
  const body: string[] = [];
  for (const [, [x, row]] of placed)
    body.push(
      `<line x1="320" y1="${middle(1)}" x2="${x}" y2="${middle(row)}" stroke="#000000" stroke-width="2"/>`,
    );
  for (const [lines, [x, row]] of placed) {
    const height = blockHeight(lines);
    const top = middle(row) - (height >> 1);
    body.push(
      `<rect x="${x - (WAY_WIDTH >> 1)}" y="${top}" width="${WAY_WIDTH}" height="${height}" fill="#ffffff" stroke="#000000"/>`,
    );
    body.push(...block(lines, x, top));
  }
  const placeHeight = blockHeight(place);
  const placeTop = middle(1) - (placeHeight >> 1);
  body.push(
    `<rect x="${320 - (PLACE_WIDTH >> 1)}" y="${placeTop}" width="${PLACE_WIDTH}" height="${placeHeight}" fill="#ffffff" stroke="#000000" stroke-width="3"/>`,
  );
  body.push(...block(place, 320, placeTop));
  const lines = [
    ...below.map((entry) => `Here: ${seen(entry)}`),
    ...(hidden > 0 ? [`+${hidden} more ways out`] : []),
    ...(sceneOnly
      ? []
      : [
          `You carry: ${view.carried.length === 0 ? "nothing" : view.carried.map(seen).join(", ")}`,
        ]),
    `With you: ${view.people.length === 0 ? "no one" : view.people.map(person).join(", ")}`,
    ...stateLines(view, scene),
    ...(view.since === undefined ? [] : [`Since your last look: ${changes(view)}`]),
  ].flatMap((words) => lined(words, WIDTH - 2 * EDGE, 14));
  const bottom = tops[2] + rows[2] + 8;
  body.push(...block(lines, EDGE, bottom, "start"));
  return svg(WIDTH, bottom + blockHeight(lines) + EDGE, body);
}

/** The picture for a record: the world's look when it shows this place, else the plain map. */
export function draw(
  view: View,
  look: Look | undefined,
  captionChanges = false,
  used?: Set<Piece>,
): string {
  return (
    (look === undefined ? undefined : styled(view, look, captionChanges, undefined, false, used)) ??
    plainMap(view)
  );
}

/** Reconstitute only the sorted layout inputs. No visitor, history or inventory row. */
export function sceneLayout(scene: PaintingScene, look: Look | undefined, backdropOnly = false) {
  const view: View = {
    place: scene.place,
    light: scene.light,
    ...(scene.lightWords && { lightWords: scene.lightWords }),
    ways: scene.ways.map((exit) => ({
      exit,
      ...(look?.places.has(scene.place) && look.places.has(exit) && { to: exit }),
    })),
    things: scene.things.map(({ name, count, holder }, index) => ({
      id: String(index),
      name: count ? `${name} ×${count}` : name,
      ...(holder !== undefined && {
        holder: { name: holder, id: String(scene.things.findIndex((t) => t.name === holder)) },
      }),
    })),
    people: scene.people.map((p) => ({ ...p, id: p.name })),
    carried: [],
  };
  return (look && styled(view, look, false, scene, backdropOnly)) ?? plainMap(view, true, scene);
}

const THREADS = {
  Saw: "none",
  Heard: "8 4",
  Told: "12 4 2 4",
  "Told · Guessed": "2 5",
};

export interface Thread {
  readonly source: keyof typeof THREADS;
  readonly pins: readonly { name: string; piece: Piece | undefined }[];
  readonly notes: readonly string[];
}

/** One narrow roll, so the source stays at reading size even with a full page of entries. */
export function drawBoard(
  title: string,
  threads: readonly Thread[],
  revealed?: string,
  used?: Set<Piece>,
): string {
  const body = [label(16, 30, title, "start", 22)];
  const images = new Map<Piece, string>();
  let y = 48;
  // At 320px wide allow 10px per monospace cell, with room for the spine and right margin.
  function write(words: string, x = 24) {
    const columns = Math.floor((310 - x) / 10);
    for (const paragraph of words.split("\n")) {
      const chars = Array.from(paragraph);
      for (let start = 0; start < chars.length; ) {
        let end = Math.min(start + columns, chars.length);
        if (end < chars.length) {
          const space = chars.slice(start, end).lastIndexOf(" ");
          if (space > 0) end = start + space;
        }
        const line = chars.slice(start, end).join("");
        body.push(
          `<text x="${x}" y="${y + 16}" font-family="monospace" font-size="16" fill="#111111">${xmlText(line)}</text>`,
        );
        y += 22;
        start = chars[end] === " " ? end + 1 : end;
      }
    }
  }
  const top = y;
  for (const { source, pins, notes } of threads) {
    body.push(
      `<line x1="10" x2="90" y1="${y + 10}" y2="${y + 10}" stroke="#111111" stroke-width="4" stroke-dasharray="${THREADS[source]}"/>`,
      label(100, y + 16, source, "start", 18),
    );
    y += 28;
    for (const { name, piece } of pins) {
      const row = y;
      if (piece) {
        // Embed a piece once even if every entry names it.
        let id = images.get(piece);
        if (!id) {
          id = `pin${images.size}`;
          images.set(piece, id);
          used?.add(piece);
          body.push(
            `<defs><image id="${id}" width="60" height="32" href="data:${piece.type};base64,${base64(piece.bytes)}"/></defs>`,
          );
        }
        body.push(`<use href="#${id}" x="20" y="${y}"/>`);
      }
      y += 4;
      write(name, piece ? 88 : 24);
      y = Math.max(row + 36, y + 4);
    }
    for (const note of notes) write(note);
    y += 16;
  }
  if (threads.length)
    body.unshift(`<rect x="9" y="${top + 10}" width="2" height="${y - top - 26}" fill="#555555"/>`);
  if (revealed) {
    body.push(label(16, y + 20, "What really happened", "start", 22));
    y += 32;
    write(revealed);
  }
  return svg(320, y + 12, body);
}
