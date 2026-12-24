import { fail } from "../../errors.js";
import { exact, isRecord, nonNegativeInteger, text } from "../../validation/shape.js";
import type { VisitorPolicy } from "../../visitor-policy.js";
import { code } from "../parsing.js";
import type { GameSubject } from "../subject.js";

/** What holds a door, a passage, a container's lid, or a thing to another thing. */
export const FASTENING_KINDS = ["lock", "latch", "bar", "wedge", "chain", "nail"] as const;
export type FasteningKind = (typeof FASTENING_KINDS)[number];

/** Where a fastening sits: on an exit (with its return), or on a thing. */
export type FasteningPlace =
  | { readonly spaceId: string; readonly exit: string }
  | { readonly entityId: string };

export interface Fastening {
  readonly id: string;
  readonly kind: FasteningKind;
  readonly on: FasteningPlace;
  /** The other thing a thing fastened by `on.entityId` is held to; absent, it fastens a container. */
  readonly to?: string;
  /** The thing whose carrying opens and fastens it, from either side. */
  readonly keyId?: string;
  /** The word that opens and fastens it, from either side. */
  readonly word?: string;
  /** The force it stands before it breaks, in kilogram-force. */
  readonly withstands: number;
  /** Whether it starts fastened; default true. */
  readonly fastened: boolean;
  /** Only its key opens it: no word, no hand, no force. */
  readonly sealed?: true;
}

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly fastenings?: readonly Fastening[];
  }
}

// A word is spoken in one breath: one short line.
const WORD_LIMIT = 64;

/** `game.fastenings`: each fastening on a listed exit or entity, at most one per exit or thing. */
export function parseFastenings(
  value: unknown,
  path: string,
  visitor: Pick<VisitorPolicy, "spaces" | "entities">,
): Fastening[] {
  if (!Array.isArray(value) || !value.length) fail(code, path, "expected a nonempty array");
  const entities = new Set(visitor.entities.map((item) => item.id));
  const ids = new Set<string>();
  const places = new Set<string>();
  return value.map((raw, i): Fastening => {
    const at = `${path}[${i}]`;
    const entry = exact(
      raw,
      ["id", "kind", "on", "withstands"],
      ["to", "keyId", "word", "fastened", "sealed"],
      at,
      code,
    );
    const id = text(entry.id, `${at}.id`, code);
    if (ids.has(id)) fail(code, `${at}.id`, "duplicate fastening");
    ids.add(id);
    const kind = FASTENING_KINDS.find((name) => name === entry.kind);
    if (!kind) fail(code, `${at}.kind`, `expected one of ${FASTENING_KINDS.join(", ")}`);
    if (!isRecord(entry.on)) fail(code, `${at}.on`, "expected an exit or an entity");
    let on: FasteningPlace;
    let doors: string[];
    if (Object.hasOwn(entry.on, "entityId")) {
      const place = exact(entry.on, ["entityId"], [], `${at}.on`, code);
      const entityId = text(place.entityId, `${at}.on.entityId`, code);
      if (!entities.has(entityId)) fail(code, `${at}.on.entityId`, "unknown entity");
      on = { entityId };
      doors = [`thing\n${entityId}`];
    } else {
      const place = exact(entry.on, ["spaceId", "exit"], [], `${at}.on`, code);
      const spaceId = text(place.spaceId, `${at}.on.spaceId`, code);
      const space = visitor.spaces.find((item) => item.id === spaceId);
      if (!space) fail(code, `${at}.on.spaceId`, "unknown space");
      const exit = text(place.exit, `${at}.on.exit`, code);
      const way = space.exits.find((item) => item.name === exit);
      if (!way) fail(code, `${at}.on.exit`, "unknown exit");
      on = { spaceId, exit };
      const back = returnExit(visitor.spaces, spaceId, exit);
      doors = [`exit\n${spaceId}\n${exit}`, ...(back ? [`exit\n${way.to}\n${back}`] : [])];
    }
    if (doors.some((door) => places.has(door)))
      fail(code, `${at}.on`, "already fastened by another fastening");
    for (const door of doors) places.add(door);
    const to = Object.hasOwn(entry, "to") ? text(entry.to, `${at}.to`, code) : undefined;
    if (to !== undefined) {
      if (!("entityId" in on)) fail(code, `${at}.to`, "only a thing is held to another");
      if (!entities.has(to) || to === on.entityId) fail(code, `${at}.to`, "unknown entity");
      if (kind !== "chain" && kind !== "nail" && kind !== "lock")
        fail(code, `${at}.kind`, "a thing is held to another by a chain, nail or lock");
    } else if (kind === "chain" || kind === "nail") {
      if ("entityId" in on) fail(code, `${at}.to`, "a chain or nail holds a thing to another");
    }
    const keyId = Object.hasOwn(entry, "keyId")
      ? text(entry.keyId, `${at}.keyId`, code)
      : undefined;
    if (keyId !== undefined && !entities.has(keyId)) fail(code, `${at}.keyId`, "unknown entity");
    const word = Object.hasOwn(entry, "word") ? text(entry.word, `${at}.word`, code) : undefined;
    if (word !== undefined && (word.length > WORD_LIMIT || /[\r\n\u2028\u2029]/u.test(word)))
      fail(code, `${at}.word`, `expected one line of at most ${WORD_LIMIT} characters`);
    const withstands = nonNegativeInteger(entry.withstands, `${at}.withstands`, code);
    if (!withstands) fail(code, `${at}.withstands`, "expected a positive integer");
    if (Object.hasOwn(entry, "fastened") && typeof entry.fastened !== "boolean")
      fail(code, `${at}.fastened`, "expected a boolean");
    if (Object.hasOwn(entry, "sealed")) {
      if (entry.sealed !== true) fail(code, `${at}.sealed`, "expected true; omit sealed otherwise");
      if (keyId === undefined) fail(code, `${at}.keyId`, "a sealed fastening needs its key");
      if (word !== undefined) fail(code, `${at}.word`, "only its key opens a sealed fastening");
    }
    return {
      id,
      kind,
      on,
      ...(to !== undefined && { to }),
      ...(keyId !== undefined && { keyId }),
      ...(word !== undefined && { word }),
      withstands,
      fastened: entry.fastened !== false,
      ...(entry.sealed === true && { sealed: true as const }),
    };
  });
}

/**
 * The exit of `exit`'s destination that leads back to `spaceId`, the door's other side: the one
 * `exit` names as its `reverse`, else the one that names `exit` as its own, else the only way back
 * when no other way joins the two places. Undefined when no return is paired with it. These are
 * the kernel's own pairing rules for a remembered passage (`reverseExit` in its visitors.ts).
 */
export function returnExit(
  spaces: readonly {
    readonly id: string;
    readonly exits: readonly {
      readonly name: string;
      readonly to: string;
      readonly reverse?: string;
    }[];
  }[],
  spaceId: string,
  exit: string,
): string | undefined {
  const room = spaces.find((space) => space.id === spaceId);
  const way = room?.exits.find((e) => e.name === exit);
  if (!room || !way) return undefined;
  if (way.reverse !== undefined) return way.reverse;
  const returns =
    spaces.find((space) => space.id === way.to)?.exits.filter((e) => e.to === spaceId) ?? [];
  const named = returns.filter((e) => e.reverse === exit);
  if (named.length === 1) return named[0]!.name;
  if (
    returns.length === 1 &&
    returns[0]!.reverse === undefined &&
    room.exits.filter((e) => e.to === way.to).length === 1
  )
    return returns[0]!.name;
  return undefined;
}

export const fastenings: GameSubject<"fastenings"> = {
  order: 140,
  parse: (value, path, { visitor }) => parseFastenings(value, path, visitor),
};
