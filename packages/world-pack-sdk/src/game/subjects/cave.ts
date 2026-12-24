import { fail } from "../../errors.js";
import { exact, isRecord, nonNegativeInteger, text } from "../../validation/shape.js";
import type { VisitorPolicy } from "../../visitor-policy.js";
import { code } from "../parsing.js";
import type { GameSubject } from "../subject.js";
import { refusePlayedCharacters } from "./characters.js";

type Item = {
  readonly id: string;
  readonly weight: number;
  readonly sound?: "hum" | "ring";
};

type Guard = {
  readonly from: string;
  readonly exit: string;
  readonly refusal: string;
} & (
  | { readonly keyId: string }
  | { readonly maximumLoad: number }
  | { readonly toolId: string; readonly targetId: string }
);

export interface CaveRules {
  readonly goal: string;
  readonly lightId: string;
  readonly items: readonly Item[];
  readonly treasures: readonly string[];
  readonly guards: readonly Guard[];
  readonly decisions: {
    readonly tinker: {
      readonly actorId: string;
      readonly fixed: "collect";
      readonly route: readonly string[];
      readonly choir: string;
      readonly trinkets: readonly string[];
    };
    readonly hermit: {
      readonly actorId: string;
      readonly fixed: "request-fork";
      readonly forkId: string;
      readonly request: string;
      readonly clue: string;
    };
  };
}

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly cave?: CaveRules;
  }
}

function list(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(code, path, "expected an array");
  return value;
}

function reference(value: unknown, path: string, ids: ReadonlySet<string>) {
  const id = text(value, path, code);
  if (!ids.has(id)) fail(code, path, "unknown cave reference");
  return id;
}

function distinct(value: unknown, path: string, ids: ReadonlySet<string>) {
  const seen = new Set<string>();
  const values = list(value, path).map((raw, i) => {
    const at = `${path}[${i}]`;
    const id = reference(raw, at, ids);
    if (seen.has(id)) fail(code, at, "duplicate cave item");
    seen.add(id);
    return id;
  });
  if (!values.length) fail(code, path, "expected at least one item");
  return values;
}

function walk(value: unknown, path: string, neighbors: ReadonlyMap<string, ReadonlySet<string>>) {
  const rooms = new Set(neighbors.keys());
  const route = list(value, path).map((entry, i) => reference(entry, `${path}[${i}]`, rooms));
  if (route.length < 2) fail(code, `${path}`, "expected a walk between rooms");
  route.forEach((from, i) => {
    const to = route[(i + 1) % route.length];
    if (from === to || !to || !neighbors.get(from)?.has(to))
      fail(code, `${path}[${i}]`, "missing passage to next stop");
  });
  return route;
}

function parseGuards(
  value: unknown,
  path: string,
  passages: ReadonlyMap<string, Set<string>>,
  portable: ReadonlySet<string>,
  fixtures: ReadonlySet<string>,
) {
  const rooms = new Set(passages.keys());
  return list(value, path).map((entry, i): Guard => {
    const at = `${path}[${i}]`;
    const fields =
      isRecord(entry) && Object.hasOwn(entry, "keyId")
        ? ["keyId"]
        : isRecord(entry) && Object.hasOwn(entry, "maximumLoad")
          ? ["maximumLoad"]
          : ["toolId", "targetId"];
    const guard = exact(entry, ["from", "exit", "refusal", ...fields], [], at, code);
    const from = reference(guard.from, `${at}.from`, rooms);
    const exit = text(guard.exit, `${at}.exit`, code);
    if (!passages.get(from)?.delete(exit))
      fail(code, `${at}.exit`, "unknown or already guarded exit");
    const base = { from, exit, refusal: text(guard.refusal, `${at}.refusal`, code) };
    if (Object.hasOwn(guard, "keyId"))
      return { ...base, keyId: reference(guard.keyId, `${at}.keyId`, portable) };
    if (Object.hasOwn(guard, "maximumLoad"))
      return {
        ...base,
        maximumLoad: nonNegativeInteger(guard.maximumLoad, `${at}.maximumLoad`, code),
      };
    return {
      ...base,
      toolId: reference(guard.toolId, `${at}.toolId`, portable),
      targetId: reference(guard.targetId, `${at}.targetId`, fixtures),
    };
  });
}

export function parseCave(
  value: unknown,
  path: string,
  visitor: Pick<VisitorPolicy, "spaces" | "entities" | "entrySpaceId">,
): CaveRules {
  const raw = exact(
    value,
    ["goal", "lightId", "items", "treasures", "guards", "decisions"],
    [],
    path,
    code,
  );
  const fixtures = new Set(visitor.entities.map(({ id }) => id));
  const portable = new Set<string>();
  let weightSum = 0;
  const items = list(raw.items, `${path}.items`).map((entry, i): Item => {
    const at = `${path}.items[${i}]`;
    const item = exact(entry, ["id", "weight"], ["sound"], at, code);
    const id = reference(item.id, `${at}.id`, fixtures);
    fixtures.delete(id);
    portable.add(id);
    const weight = nonNegativeInteger(item.weight, `${at}.weight`, code);
    weightSum += weight;
    if (!weight || !Number.isSafeInteger(weightSum))
      fail(code, `${at}.weight`, "expected a positive weight and a safe total load");
    if (!Object.hasOwn(item, "sound")) return { id, weight };
    if (item.sound !== "hum" && item.sound !== "ring")
      fail(code, `${at}.sound`, "expected hum or ring");
    return { id, weight, sound: item.sound };
  });
  const lightId = reference(raw.lightId, `${path}.lightId`, portable);
  if (!visitor.entities.some((entity) => entity.id === lightId && entity.light))
    fail(code, `${path}.lightId`, "expected a light source");
  const passages = new Map(
    visitor.spaces.map((space) => [space.id, new Set(space.exits.map((exit) => exit.name))]),
  );
  const neighbors = new Map(
    visitor.spaces.map((space) => [space.id, new Set(space.exits.map((exit) => exit.to))]),
  );
  const rooms = new Set(passages.keys());
  const decisionsAt = `${path}.decisions`;
  const decisions = exact(raw.decisions, ["tinker", "hermit"], [], decisionsAt, code);
  const t = `${decisionsAt}.tinker`;
  const h = `${decisionsAt}.hermit`;
  const tinker = exact(
    decisions.tinker,
    ["actorId", "fixed", "route", "choir", "trinkets"],
    [],
    t,
    code,
  );
  const hermit = exact(
    decisions.hermit,
    ["actorId", "fixed", "forkId", "request", "clue"],
    [],
    h,
    code,
  );
  if (tinker.fixed !== "collect") fail(code, `${t}.fixed`, "expected collect");
  if (hermit.fixed !== "request-fork") fail(code, `${h}.fixed`, "expected request-fork");
  const tinkerId = reference(tinker.actorId, `${t}.actorId`, fixtures);
  fixtures.delete(tinkerId);
  const hermitId = reference(hermit.actorId, `${h}.actorId`, fixtures);
  fixtures.delete(hermitId);
  const route = walk(tinker.route, `${t}.route`, neighbors);
  const choir = reference(tinker.choir, `${t}.choir`, rooms);
  if (choir === visitor.entrySpaceId) fail(code, `${t}.choir`, "choir must be away from home");
  const forkId = reference(hermit.forkId, `${h}.forkId`, portable);
  if (forkId === lightId) fail(code, `${h}.forkId`, "expected a separate fork");
  const trinkets = distinct(
    tinker.trinkets,
    `${t}.trinkets`,
    new Set(
      items
        .filter((item) => !item.sound && item.id !== lightId && item.id !== forkId)
        .map((item) => item.id),
    ),
  );
  for (const id of trinkets) portable.delete(id);
  const guards = parseGuards(raw.guards, `${path}.guards`, passages, portable, fixtures);
  portable.delete(lightId);
  portable.delete(forkId);
  return {
    goal: text(raw.goal, `${path}.goal`, code),
    lightId,
    items,
    guards,
    treasures: distinct(raw.treasures, `${path}.treasures`, portable),
    decisions: {
      tinker: { actorId: tinkerId, fixed: tinker.fixed, route, choir, trinkets },
      hermit: {
        actorId: hermitId,
        fixed: hermit.fixed,
        forkId,
        request: text(hermit.request, `${h}.request`, code),
        clue: text(hermit.clue, `${h}.clue`, code),
      },
    },
  };
}

export const cave: GameSubject<"cave"> = {
  kinds: ["cave"],
  whole: true,
  order: 0,
  parse: (value, path, { visitor }) => parseCave(value, path, visitor),
  settle: {
    order: 1,
    check: (parsed, _, game) => refusePlayedCharacters({ cave: parsed }, game),
  },
};
