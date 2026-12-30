import { type LightSource, type PictureLight, pictureLighting } from "./media.js";

/**
 * The reader unless the owner sets another. From Assetgrove's 25-board test: it read lettering
 * exactly, misspelt signs included, where `openai/gpt-4.1-mini` misread 2 of 25.
 */
export const DEFAULT_READER = "google/gemini-3-flash";

export { PAINTING_RECIPE, paintingKey } from "./painting-key.js";

interface Named {
  readonly id: string;
  readonly name: string;
}
interface PaintingAnswer {
  readonly living?: true;
  readonly inventory?: readonly LightSource[];
  readonly guestId: string;
  readonly light: PictureLight;
  readonly lightWords?: string;
  readonly visibleFacts?: readonly { readonly subject: string; readonly words: string }[];
  readonly look:
    | { readonly ok: false }
    | {
        readonly ok: true;
        readonly name: string;
        readonly spaceId?: string;
        readonly selfId?: string;
        readonly exits: readonly { name: string; destination?: string }[];
        readonly entities: readonly (Named & LightSource & { container?: Named })[];
      };
  readonly people: readonly (Named & { kind: "visitor" | "inhabitant" })[];
}

interface States {
  readonly states?: readonly string[];
}

interface SceneThing extends States {
  readonly name: string;
  readonly lit?: boolean;
  readonly holder?: string;
  readonly piece: string;
  readonly count?: number;
}

export interface PaintingScene extends States {
  readonly lightWords?: string;
  readonly place: string;
  readonly placePiece?: string;
  readonly light: Exclude<PictureLight, "dark">;
  readonly ways: readonly string[];
  readonly things: readonly SceneThing[];
  /** A visitor is named by a neutral label: a player's name never reaches a model. */
  readonly people: readonly (States & {
    name: string;
    kind: "visitor" | "inhabitant";
    piece?: string;
  })[];
}

const clean = (name: string) => name.normalize("NFC").trim();
function compare(a: unknown, b: unknown) {
  const x = JSON.stringify(a),
    y = JSON.stringify(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Labels for `count` visitors, none of them a name the author has `taken`. */
export function visitorLabels(count: number, taken: Iterable<string>): string[] {
  const used = new Set([...taken].map((name) => clean(name).toLowerCase()));
  if (count === 1 && !used.has("visitor")) return ["visitor"];
  const labels: string[] = [];
  for (let n = 1; labels.length < count; n++)
    if (!used.has(`visitor ${n}`)) labels.push(`visitor ${n}`);
  return labels;
}

/** Decision: a longer caption can't be lettered legibly in one of six panels. */
export const MAX_CAPTION = 200;

/** One caption a comic can letter, cut between words and never inside one of the `whole` words. */
export function fitCaption(text: string, whole: Iterable<string> = []): string {
  const spaced = (words: string) => clean(words).replace(/\s+/gu, " ");
  const flat = spaced(text);
  if (flat.length <= MAX_CAPTION) return flat;
  const cut = flat.slice(0, MAX_CAPTION);
  const space = cut.lastIndexOf(" ");
  // One very long word, or a script without spaces, is cut between characters.
  let end = space > MAX_CAPTION / 2 ? space : MAX_CAPTION - 1;
  const names = [...whole].map(spaced).filter((name) => name !== "");
  const divided = () =>
    names
      .map((name) => flat.lastIndexOf(name, end - 1))
      .find((start, n) => start > 0 && start + names[n]!.length > end);
  for (let start = divided(); start !== undefined; start = divided()) end = start;
  return (
    flat
      .slice(0, end)
      .replace(/[\uD800-\uDBFF]$/u, "")
      .trimEnd() + "…"
  );
}

/** Only what is visible and lettered, independent of handles except for selecting artwork. */
export function paintingScene(
  answer: PaintingAnswer,
  art: readonly string[] | { thingIds?: readonly string[]; namedPieces?: readonly string[] } = [],
  edition: "turn" | "shipped" = "turn",
): PaintingScene | undefined {
  const { look, light, guestId, people } = answer;
  if (!look.ok || light === "dark") return;
  const { thingIds, namedPieces } =
    "length" in art ? { thingIds: art, namedPieces: undefined } : art;
  const own = new Set(thingIds);
  const named = new Set(namedPieces);
  const tile = look.spaceId && `place:${look.spaceId}`;
  const visible = new Map<string, string[]>();
  for (const { subject, words } of answer.visibleFacts ?? []) {
    const states = visible.get(subject) ?? [];
    states.push(clean(words));
    visible.set(subject, states);
  }
  const statesOf = (id: string) => {
    const states = visible.get(id);
    return states ? { states: states.sort() } : {};
  };
  const groups = new Map<string, SceneThing>();
  for (const { id, name, lit, container } of look.entities) {
    const thing = {
      name: clean(name),
      ...statesOf(id),
      ...(lit !== undefined && { lit }),
      ...(container && { holder: clean(container.name) }),
      piece: own.has(id) ? `thing:${id}` : lit ? "thing.lit" : "thing",
    };
    const key = JSON.stringify(thing);
    const prior = groups.get(key);
    groups.set(key, prior ? { ...thing, count: (prior.count ?? 1) + 1 } : thing);
  }
  const place = clean(look.name);
  // A shipped scene is shared across visitors who remember different destinations.
  const ways = look.exits
    .map((exit) => clean(edition === "shipped" ? exit.name : (exit.destination ?? exit.name)))
    .sort();
  const things = [...groups.values()].sort(compare);
  const others = people.filter((p) => p.id !== guestId && p.id !== look.selfId);
  const pieceOf = ({ id }: Named) => {
    const piece = `person:${id}`;
    return named.has(piece) ? { piece } : {};
  };
  const residents = others
    .filter((p) => p.kind === "inhabitant")
    .map((p) => ({ name: clean(p.name), kind: p.kind, ...pieceOf(p), ...statesOf(p.id) }));
  // In piece order, so that the same portraits get the same labels whoever is listed first.
  const visitors = others
    .filter((p) => p.kind === "visitor")
    .map((p) => ({ ...pieceOf(p), ...statesOf(p.id) }))
    .sort(compare);
  const labels = visitorLabels(visitors.length, [
    place,
    ...ways,
    ...things.flatMap(({ name, holder }) => [name, holder ?? name]),
    ...residents.map(({ name }) => name),
  ]);
  return {
    place,
    ...(tile && named.has(tile) && { placePiece: tile }),
    light,
    ...pictureLighting(answer),
    ...statesOf("here"),
    ways,
    things,
    people: [
      ...residents,
      ...visitors.map((piece, n) => ({ name: labels[n]!, kind: "visitor" as const, ...piece })),
    ].sort(compare),
  };
}
