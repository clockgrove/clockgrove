import { type LightSource, type PictureLight, pictureLighting } from "./media.js";

/**
 * The reader unless the owner sets another. From Assetgrove's 25-board test: it read lettering
 * exactly, misspelt signs included, where `openai/gpt-4.1-mini` misread 2 of 25.
 */
export const DEFAULT_READER = "google/gemini-3-flash";

export {
  PAINTING_RECIPE,
  type PainterIdentity,
  painterIdentity,
  paintingKey,
} from "./painting-key.js";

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
  readonly visibleFacts?: readonly {
    readonly subject: string;
    readonly words: string;
    readonly fact: string;
    readonly value: string;
  }[];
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
  readonly lit?: boolean;
  readonly name: string;
  readonly spot?: readonly [number, number];
  readonly holder?: string;
  readonly piece: string;
  readonly count?: number;
}

// Of 25%, 33% and 45%, painted for real, a third passed its check and kept each name with its own
// piece. At 45% a crowded frame held 23 pieces and the painter put names on the wrong ones.
export const CLOSE_UP_SHARE = 0.33;
type Point = readonly [number, number];
export interface PaintingScene extends States {
  readonly frame?: Point;
  readonly captionedLight?: true;
  readonly backdropLettering?: readonly string[];
  readonly lightWords?: string;
  readonly place: string;
  readonly placePiece?: string;
  readonly light: Exclude<PictureLight, "dark">;
  readonly ways: readonly string[];
  readonly things: readonly SceneThing[];
  /** A visitor is named by a neutral label: a player's name never reaches a model. */
  readonly people: readonly (States & {
    name: string;
    spot?: Point;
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

export interface PictureArt {
  readonly frame?: Point;
  readonly backdropLettering?: Readonly<Record<string, readonly string[]>>;
  readonly facts?: readonly string[];
  readonly families?: Readonly<Record<string, string>>;
  readonly spots?: Readonly<Record<string, readonly [number, number]>>;
  readonly thingIds?: readonly string[];
  readonly namedPieces?: readonly string[];
}

type State = { readonly fact: string; readonly value: string; readonly words: string };

/** A game answer can report burning directly. Prefer the observer's own caption when present. */
export function pictureStates(states: readonly State[], lit?: boolean): readonly State[] {
  if (lit === undefined || states.some((state) => state.fact === "lit")) return states;
  return [...states, { fact: "lit", value: lit ? "lit" : "unlit", words: lit ? "lit" : "not lit" }];
}

type Reading = Pick<State, "fact" | "value">;

function variant({ fact, value }: Reading) {
  return encodeURIComponent(fact) + "=" + encodeURIComponent(value);
}

export function pictureShows(piece: string, reading: Reading): boolean {
  return piece.split("@").slice(1).includes(variant(reading));
}

/** Index authored variants once per look operation. Never enumerate subsets of a live scene. */
export function pictureSelector(keys: ReadonlySet<string>) {
  const pieces = new Map<string, { key: string; needs: string[] }[]>();
  let combined = false;
  for (const key of keys) {
    const [scope, ...needs] = key.split("@");
    if (!scope || (scope === "place" && !needs.length)) continue;
    if (new Set(needs.map((part) => part.split("=")[0])).size !== needs.length) continue;
    if (needs.length > 1) combined = true;
    const variants = pieces.get(scope) ?? [];
    variants.push({ key, needs });
    pieces.set(scope, variants);
  }
  for (const variants of pieces.values()) {
    variants.sort((a, b) => b.needs.length - a.needs.length || (a.key < b.key ? -1 : 1));
  }
  return (
    kind: "thing" | "visitor" | "inhabitant" | "place",
    id: string,
    states: readonly Reading[],
    family?: string,
    light = "daylight",
  ): string => {
    if (kind === "place" && light === "dark") return "place.dark";
    const person = kind === "visitor" || kind === "inhabitant";
    const common = person ? `person.${kind}` : kind;
    const available = new Set(states.map(variant));
    const scopes = [
      ...(id ? [`${person ? "person" : kind}:${id}`] : []),
      ...(typeof family === "string" ? [`family:${family}`] : []),
      common,
    ];
    let best;
    for (const scope of scopes) {
      const match = pieces
        .get(scope)
        ?.find(({ needs }) => needs.every((part) => available.has(part)));
      if (!match) continue;
      if (!combined) return match.key;
      if (!best || match.needs.length > best.needs.length) best = match;
    }
    return best?.key ?? (kind === "place" ? `place.${light}` : common);
  };
}

export function picturePiece(
  keys: ReadonlySet<string>,
  ...args: Parameters<ReturnType<typeof pictureSelector>>
) {
  return pictureSelector(keys)(...args);
}

/** Only what is visible and lettered, independent of handles except for selecting artwork. */
export function paintingScene(
  answer: PaintingAnswer,
  art: readonly string[] | PictureArt = [],
  edition: "turn" | "shipped" = "turn",
): PaintingScene | undefined {
  const { look, light, guestId, people } = answer;
  if (!look.ok || light === "dark") return;
  const { thingIds, namedPieces, facts, families, spots, frame, backdropLettering }: PictureArt =
    "length" in art ? { thingIds: art } : art;
  const keys = new Set([...(thingIds ?? []).map((id) => "thing:" + id), ...(namedPieces ?? [])]);
  const select = pictureSelector(keys);
  const visible = new Map<string, State[]>();
  for (const entry of answer.visibleFacts ?? []) {
    if (facts && !facts.includes(entry.fact)) continue;
    const states = visible.get(entry.subject) ?? [];
    states.push(entry);
    visible.set(entry.subject, states);
  }
  const captions = (states: readonly State[]) =>
    states.length ? { states: states.map((s) => clean(s.words)).sort() } : {};
  const conditions = visible.get("here") ?? [];
  const lighting = light === "lantern" ? "illuminated" : light;
  const category = lighting === "ambient" ? "daylight" : lighting;
  const tile = select("place", look.spaceId ?? "", conditions, undefined, category);
  const groups = new Map<string, SceneThing>();
  for (const { id, name, lit, container } of look.entities) {
    const states = pictureStates(
      visible.get(id) ?? [],
      !facts || facts.includes("lit") ? lit : undefined,
    );
    const spot = spots && Object.hasOwn(spots, id) ? spots[id] : undefined;
    const thing = {
      name: clean(name),
      ...(lit !== undefined && { lit }),
      ...captions(lit === false ? states.filter((s) => s.fact !== "lit") : states),
      ...(spot && { spot }),
      ...(container && { holder: clean(container.name) }),
      piece: select("thing", id, states, families?.[id]),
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
  const pieceOf = ({ id, kind }: (typeof people)[number]) => {
    const states = visible.get(id) ?? [];
    const piece = select(kind, id, states, families?.[id]);
    const spot = spots && Object.hasOwn(spots, id) && spots[id];
    return {
      ...(spot && { spot }),
      ...(piece !== `person.${kind}` && { piece }),
      ...captions(states),
    };
  };
  const residents = others
    .filter((p) => p.kind === "inhabitant")
    .map((p) => ({ name: clean(p.name), kind: p.kind, ...pieceOf(p) }));
  // In piece order, so that the same portraits get the same labels whoever is listed first.
  const visitors = others
    .filter((p) => p.kind === "visitor")
    .map((p) => ({ ...pieceOf(p) }))
    .sort(compare);
  const labels = visitorLabels(visitors.length, [
    place,
    ...ways,
    ...things.flatMap(({ name, holder }) => [name, holder ?? name]),
    ...residents.map(({ name }) => name),
  ]);
  // Stateless requests retain the exact light supplied by the game in their hashed scene.
  const hasStates =
    conditions.length ||
    things.some((t) => t.states) ||
    residents.some((p) => p.states) ||
    visitors.some((p) => p.states);
  const lettering = backdropLettering?.[tile];
  return {
    ...(frame && { frame }),
    ...(lettering && { backdropLettering: lettering }),
    ...(conditions.some((s) => s.fact === "light") && { captionedLight: true }),
    place,
    ...(tile !== `place.${category}` && { placePiece: tile }),
    light: hasStates ? lighting : light,
    ...pictureLighting(answer),
    ...captions(conditions),
    ways,
    things,
    people: [
      ...residents,
      ...visitors.map((piece, n) => ({ name: labels[n]!, kind: "visitor" as const, ...piece })),
    ].sort(compare),
  };
}
