import { fail } from "./errors.js";
import { exact, isRecord, nonNegativeInteger, text } from "./validation/shape.js";

export const uses = ["strike", "open", "pry", "consume"] as const;
const senses = ["listen", "touch", "light", "extinguish"] as const;

export type GameFact =
  | { readonly kind: "sound-stopped" | "sound-returned"; readonly soundId: string }
  | { readonly kind: "sensed"; readonly sense: (typeof senses)[number] }
  | { readonly kind: "moved"; readonly spaceId: string }
  | { readonly kind: "put"; readonly objectId: string; readonly containerId: string }
  | { readonly kind: "pickup" | "drop"; readonly objectId: string }
  | { readonly kind: "use"; readonly use: (typeof uses)[number]; readonly targetId: string };

export interface PrivateGameRules {
  readonly points?: readonly {
    readonly id: string;
    readonly when: GameFact;
    readonly value?: number;
  }[];
  readonly maximumScore?: number;
  readonly ranks?: readonly { readonly score: number; readonly title: string }[];
  readonly win?: GameFact | { readonly points: readonly string[] };
}

const code = "INVALID_POLICY";

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(code, path, "expected an array");
  return value;
}

function reference(value: unknown, path: string, ids: ReadonlySet<string>) {
  const id = text(value, path, code);
  if (!ids.has(id)) fail(code, path, "unknown game reference");
  return id;
}

function positive(value: unknown, path: string) {
  const n = nonNegativeInteger(value, path, code);
  if (!n) fail(code, path, "expected a positive integer");
  return n;
}

export function parseGame(
  value: unknown,
  path: string,
  spaces: ReadonlySet<string>,
  entities: ReadonlySet<string>,
  sounds: ReadonlySet<string>,
): PrivateGameRules {
  const game = exact(value, [], ["points", "win", "maximumScore", "ranks"], path, code);
  function fact(raw: unknown, at: string): GameFact {
    if (!isRecord(raw)) fail(code, at, "expected a game event");
    const kind = raw.kind;
    const fields = (...keys: string[]) => exact(raw, ["kind", ...keys], [], at, code);
    switch (kind) {
      case "moved":
        fields("spaceId");
        return { kind, spaceId: reference(raw.spaceId, `${at}.spaceId`, spaces) };
      case "pickup":
      case "drop":
        fields("objectId");
        return { kind, objectId: reference(raw.objectId, `${at}.objectId`, entities) };
      case "put":
        fields("objectId", "containerId");
        return {
          kind,
          objectId: reference(raw.objectId, `${at}.objectId`, entities),
          containerId: reference(raw.containerId, `${at}.containerId`, entities),
        };
      case "use": {
        fields("use", "targetId");
        const use = uses.find((name) => name === raw.use);
        if (!use) fail(code, `${at}.use`, "unknown use");
        return { kind, use, targetId: reference(raw.targetId, `${at}.targetId`, entities) };
      }
      case "sensed": {
        fields("sense");
        const sense = senses.find((name) => name === raw.sense);
        if (!sense) fail(code, `${at}.sense`, "unknown sense");
        return { kind, sense };
      }
      case "sound-stopped":
      case "sound-returned":
        fields("soundId");
        return { kind, soundId: reference(raw.soundId, `${at}.soundId`, sounds) };
      default:
        return fail(code, `${at}.kind`, "unknown game event");
    }
  }

  const ids = new Set<string>();
  const points = Object.hasOwn(game, "points")
    ? list(game.points, `${path}.points`).map((raw, i) => {
        const at = `${path}.points[${i}]`;
        const point = exact(raw, ["id", "when"], ["value"], at, code);
        const id = text(point.id, `${at}.id`, code);
        if (ids.has(id)) fail(code, `${at}.id`, "duplicate point");
        ids.add(id);
        return {
          id,
          when: fact(point.when, `${at}.when`),
          ...(Object.hasOwn(point, "value") ? { value: positive(point.value, `${at}.value`) } : {}),
        };
      })
    : undefined;
  const total = points?.reduce((sum, point) => sum + (point.value ?? 1), 0) ?? 0;
  if (!Number.isSafeInteger(total))
    fail(code, `${path}.points`, "score exceeds safe integer range");
  const maximumScore = Object.hasOwn(game, "maximumScore")
    ? positive(game.maximumScore, `${path}.maximumScore`)
    : undefined;
  if (maximumScore !== undefined && (!total || maximumScore < total))
    fail(code, `${path}.maximumScore`, "expected a maximum covering all points");
  const thresholds = new Set<number>();
  const ranks = Object.hasOwn(game, "ranks")
    ? list(game.ranks, `${path}.ranks`).map((raw, i) => {
        const at = `${path}.ranks[${i}]`;
        const rank = exact(raw, ["score", "title"], [], at, code);
        const score = nonNegativeInteger(rank.score, `${at}.score`, code);
        if (!total || thresholds.has(score) || score > (maximumScore ?? total))
          fail(code, `${at}.score`, "expected a distinct score within range");
        thresholds.add(score);
        return { score, title: text(rank.title, `${at}.title`, code) };
      })
    : undefined;

  function win(raw: unknown, at: string) {
    if (!isRecord(raw) || !Object.hasOwn(raw, "points")) return fact(raw, at);
    exact(raw, ["points"], [], at, code);
    const required = list(raw.points, `${at}.points`).map((id, i) =>
      reference(id, `${at}.points[${i}]`, ids),
    );
    if (!required.length || new Set(required).size !== required.length)
      fail(code, `${at}.points`, "expected a nonempty set of points");
    return { points: required };
  }
  return {
    ...(points && { points }),
    ...(maximumScore !== undefined && { maximumScore }),
    ...(ranks && { ranks }),
    ...(Object.hasOwn(game, "win") && { win: win(game.win, `${path}.win`) }),
  };
}
