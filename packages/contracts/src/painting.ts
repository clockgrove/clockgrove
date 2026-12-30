/**
 * The reader unless the owner sets another. From Assetgrove's 25-board test: it read lettering
 * exactly, misspelt signs included, where `openai/gpt-4.1-mini` misread 2 of 25.
 */
export const DEFAULT_READER = "google/gemini-3-flash";

// Bump whenever the painting request or its acceptance rules change.
export const PAINTING_RECIPE = 1;

interface Named {
  readonly id: string;
  readonly name: string;
}
interface PaintingAnswer {
  readonly guestId: string;
  readonly light: "daylight" | "lantern" | "dark";
  readonly look:
    | { readonly ok: false }
    | {
        readonly ok: true;
        readonly name: string;
        readonly spaceId?: string;
        readonly selfId?: string;
        readonly exits: readonly { name: string; destination?: string }[];
        readonly entities: readonly (Named & { lit?: boolean; container?: Named })[];
      };
  readonly people: readonly (Named & { kind: "visitor" | "inhabitant" })[];
}

interface SceneThing {
  readonly name: string;
  readonly lit?: boolean;
  readonly holder?: string;
  readonly piece: string;
  readonly count?: number;
}

export interface PaintingScene {
  readonly place: string;
  readonly placePiece?: string;
  readonly light: "daylight" | "lantern";
  readonly ways: readonly string[];
  readonly things: readonly SceneThing[];
  readonly people: readonly { name: string; kind: "visitor" | "inhabitant"; piece?: string }[];
}

const clean = (name: string) => name.normalize("NFC").trim();
function compare(a: unknown, b: unknown) {
  const x = JSON.stringify(a),
    y = JSON.stringify(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Only what is visible and lettered, independent of handles except for selecting artwork. */
export function paintingScene(
  { look, light, guestId, people }: PaintingAnswer,
  art: readonly string[] | { thingIds?: readonly string[]; namedPieces?: readonly string[] } = [],
  edition: "turn" | "shipped" = "turn",
): PaintingScene | undefined {
  if (!look.ok || light === "dark") return;
  const { thingIds, namedPieces } =
    "length" in art ? { thingIds: art, namedPieces: undefined } : art;
  const own = new Set(thingIds);
  const named = new Set(namedPieces);
  const tile = look.spaceId && `place:${look.spaceId}`;
  const groups = new Map<string, SceneThing>();
  for (const { id, name, lit, container } of look.entities) {
    const thing = {
      name: clean(name),
      ...(lit !== undefined && { lit }),
      ...(container && { holder: clean(container.name) }),
      piece: own.has(id) ? `thing:${id}` : lit ? "thing.lit" : "thing",
    };
    const key = JSON.stringify(thing);
    const prior = groups.get(key);
    groups.set(key, prior ? { ...thing, count: (prior.count ?? 1) + 1 } : thing);
  }
  return {
    place: clean(look.name),
    ...(tile && named.has(tile) && { placePiece: tile }),
    light,
    // A shipped scene is shared across visitors who remember different destinations.
    ways: look.exits
      .map((exit) => clean(edition === "shipped" ? exit.name : (exit.destination ?? exit.name)))
      .sort(),
    things: [...groups.values()].sort(compare),
    people: people
      .filter((p) => p.id !== guestId && p.id !== look.selfId)
      .map(({ id, name, kind }) => {
        const piece = `person:${id}`;
        return { name: clean(name), kind, ...(named.has(piece) && { piece }) };
      })
      .sort(compare),
  };
}

export async function paintingKey(
  scene: PaintingScene,
  pictureLookDigest: string,
  painterModel: string,
  recipe: number = PAINTING_RECIPE,
  owner?: { worldId: string; holder: string },
) {
  const bytes = new TextEncoder().encode(
    JSON.stringify([
      "painting",
      recipe,
      pictureLookDigest,
      painterModel,
      scene,
      ...(owner ? [owner.worldId, owner.holder] : []),
    ]),
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
