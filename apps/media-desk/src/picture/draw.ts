// Draws the record as SVG. The bytes depend only on the record and the look file's pieces, so the
// same record always gives the same picture (docs/adr/2026-12-23-media-desk-svg-pictures.md).
import { changes, LIGHT, person, seen } from "./alt.js";
import type { Look, Piece, Point } from "./look.js";
import type { SeenPerson, SeenThing, View } from "./view.js";

const xmlText = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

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

export function label(x: number, y: number, words: string, anchor = "middle", size = 14): string {
  return `<text x="${x}" y="${y}" font-family="sans-serif" font-size="${size}" text-anchor="${anchor}" fill="#000000">${xmlText(words)}</text>`;
}

/** Draws with the world's look file, or undefined when the current place is not in it. */
function styled(view: View, look: Look): string | undefined {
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
    if (found === undefined) throw new Error(`The look file has no piece ${key}`);
    return found;
  };
  const body: string[] = [];
  const place = (name: string, at: Point, key: string) => {
    const entry = look.places.get(name);
    if (entry === undefined) return;
    body.push(image(piece(key), at, look.tile));
    body.push(image(piece(entry.sign), [at[0], at[1] - (look.tile[1] >> 1)], look.sign));
    body.push(label(at[0], at[1] + (look.tile[1] >> 1) + 16, entry.short));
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
  place(view.place, at, `place.${view.light}`);
  const token = (key: string, slot: Point, isNew: boolean | undefined) => {
    body.push(image(piece(key), slot, look.token));
    if (isNew)
      body.push(
        image(
          piece("new"),
          [slot[0] + (look.token[0] >> 1), slot[1] - (look.token[1] >> 1)],
          look.token,
        ),
      );
  };
  const relative = ([dx, dy]: Point): Point => [at[0] + dx, at[1] + dy];
  const thingKey = (entry: SeenThing) =>
    entry.lit === true
      ? "thing.lit"
      : look.pieces.has(`thing:${entry.id}`)
        ? `thing:${entry.id}`
        : "thing";
  const row = <T extends { new?: true }>(
    entries: readonly T[],
    slots: readonly Point[],
    key: (entry: T) => string,
    unseen = 0,
  ) => {
    entries.slice(0, slots.length).forEach((entry, index) => {
      token(key(entry), slots[index] as Point, entry.new);
    });
    const more = Math.max(0, entries.length - slots.length) + unseen;
    const last = slots.at(-1);
    if (more > 0 && last !== undefined)
      body.push(label(last[0] + look.token[0], last[1] + 5, `+${more}`, "start"));
  };
  // A holder may lie here or be carried, so it is looked for in both rows, loose things first: a
  // group's handle can name a loose thing and a held one.
  const entries = [...view.things, ...view.carried];
  const holders = new Map<string, SeenThing>();
  for (const entry of [...entries.filter((e) => !e.holder), ...entries.filter((e) => e.holder)])
    if (!holders.has(entry.id)) holders.set(entry.id, entry);
  /** The thing at the bottom of an entry's holders. */
  const bottom = (entry: SeenThing): SeenThing => {
    const passed = new Set([entry]);
    for (let at = entry; ; ) {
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
    const at = new Map(own.slice(0, slots.length).map((entry, index) => [entry, slots[index]!]));
    const held = entries.filter((entry) => {
      const root = roots.get(entry)!;
      return root !== entry && own.includes(root);
    });
    const unseen = held.filter((entry) => !at.has(roots.get(entry)!)).length;
    // The holders first, so a held thing is drawn over its holder.
    row(own, slots, thingKey, unseen);
    const stacked = new Map<SeenThing, number>();
    for (const entry of held) {
      const root = roots.get(entry)!;
      const base = at.get(root);
      if (base === undefined) continue;
      const height = (stacked.get(root) ?? 0) + 1;
      stacked.set(root, height);
      token(thingKey(entry), [base[0], base[1] - (look.token[1] >> 1) * height], entry.new);
    }
  };
  row(
    view.people,
    look.slots.people.map(relative),
    (person: SeenPerson) => `person.${person.kind}`,
  );
  token("you", relative(look.slots.you), false);
  things(view.things, look.slots.things.map(relative));
  things(view.carried, look.slots.carried);
  return svg(width, height, body);
}

/** Where a way out sits on the plain map, by its compass name; other names take what is free. */
const SPOTS: readonly (readonly [string, Point])[] = [
  ["north", [320, 40]],
  ["northeast", [560, 40]],
  ["east", [560, 200]],
  ["southeast", [560, 360]],
  ["south", [320, 360]],
  ["southwest", [80, 360]],
  ["west", [80, 200]],
  ["northwest", [80, 40]],
];
const ALSO: Record<string, string> = { up: "northeast", down: "southwest" };
const HERE_LINES = 5;
const wayWords = ({ exit, to }: View["ways"][number]) =>
  to === undefined ? exit : `${exit} to ${to}`;

/** The plain labelled map: the place, its light, its ways out, what is here and carried. */
export function plainMap(view: View): string {
  const body: string[] = [];
  const free = new Map(SPOTS);
  const placed: [string, Point][] = [];
  const rest: View["ways"][number][] = [];
  for (const way of view.ways) {
    const spot = free.get(way.exit) ?? free.get(ALSO[way.exit] ?? "");
    const key = free.has(way.exit) ? way.exit : ALSO[way.exit];
    if (spot === undefined || key === undefined) {
      rest.push(way);
      continue;
    }
    free.delete(key);
    placed.push([wayWords(way), spot]);
  }
  for (const way of rest) {
    const next = free.entries().next();
    if (next.done) break;
    free.delete(next.value[0]);
    placed.push([wayWords(way), next.value[1]]);
  }
  const hidden = view.ways.length - placed.length;
  for (const [, [x, y]] of placed)
    body.push(`<line x1="320" y1="200" x2="${x}" y2="${y}" stroke="#000000" stroke-width="2"/>`);
  for (const [words, [x, y]] of placed) {
    body.push(
      `<rect x="${x - 75}" y="${y - 22}" width="150" height="44" fill="#ffffff" stroke="#000000"/>`,
    );
    body.push(label(x, y + 5, words, "middle", 12));
  }
  body.push(
    `<rect x="210" y="130" width="220" height="140" fill="#ffffff" stroke="#000000" stroke-width="3"/>`,
  );
  body.push(label(320, 152, view.place, "middle", 16));
  body.push(label(320, 170, LIGHT[view.light], "middle", 12));
  // When not all fit, the held things come first, and those past the box get a line each below.
  const full = view.things.length > HERE_LINES;
  const held = view.things.filter((entry) => entry.holder);
  const here = full ? [...held, ...view.things.filter((entry) => !entry.holder)] : view.things;
  const shown = full ? here.slice(0, HERE_LINES - 1) : here;
  const below = full ? held.slice(shown.length) : [];
  shown.forEach((entry, index) => {
    body.push(label(320, 190 + index * 16, seen(entry), "middle", 12));
  });
  const more = here.length - shown.length - below.length;
  if (more > 0) body.push(label(320, 190 + shown.length * 16, `+${more} more`, "middle", 12));
  const lines = [
    ...below.map((entry) => `Here: ${seen(entry)}`),
    ...(hidden > 0 ? [`+${hidden} more ways out`] : []),
    `You carry: ${view.carried.length === 0 ? "nothing" : view.carried.map(seen).join(", ")}`,
    `With you: ${view.people.length === 0 ? "no one" : view.people.map(person).join(", ")}`,
    ...(view.since === undefined ? [] : [`Since your last look: ${changes(view)}`]),
  ];
  lines.forEach((words, index) => {
    body.push(label(16, 420 + index * 22, words, "start"));
  });
  return svg(640, 420 + lines.length * 22, body);
}

/** The picture for a record: the world's look when it shows this place, else the plain map. */
export function draw(view: View, look: Look | undefined): string {
  return (look === undefined ? undefined : styled(view, look)) ?? plainMap(view);
}
