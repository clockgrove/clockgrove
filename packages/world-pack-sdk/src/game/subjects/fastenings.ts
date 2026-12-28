import {
  FASTENING_KINDS,
  type Fastening,
  type FasteningPlace,
  returnExit,
} from "@clockgrove/domain";

export {
  FASTENING_KINDS,
  type Fastening,
  type FasteningKind,
  type FasteningPlace,
  returnExit,
} from "@clockgrove/domain";

import { fail } from "../../errors.js";
import { exact, isRecord, nonNegativeInteger, text } from "../../validation/shape.js";
import type { VisitorPolicy } from "../../visitor-policy.js";
import { code } from "../parsing.js";
import type { GameSubject } from "../subject.js";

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
  mode: "living" | "game" = "game",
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
      [
        "to",
        "keyId",
        "word",
        "fastened",
        "sealed",
        ...(mode === "living" ? ["allowWhisper", "alternateKeys"] : []),
      ],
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
    let alternateKeys: string[] | undefined;
    if (Object.hasOwn(entry, "alternateKeys")) {
      if (!keyId || !Array.isArray(entry.alternateKeys) || !entry.alternateKeys.length)
        fail(code, at + ".alternateKeys", "expected additional keys alongside keyId");
      const seen = new Set([keyId]);
      alternateKeys = entry.alternateKeys.map((value, j) => {
        const path = at + ".alternateKeys[" + j + "]";
        const key = text(value, path, code);
        if (!entities.has(key) || seen.has(key)) fail(code, path, "expected a distinct key entity");
        seen.add(key);
        return key;
      });
    }
    const word = Object.hasOwn(entry, "word") ? text(entry.word, `${at}.word`, code) : undefined;
    if (word !== undefined && (word.length > WORD_LIMIT || /[\r\n\u2028\u2029]/u.test(word)))
      fail(code, `${at}.word`, `expected one line of at most ${WORD_LIMIT} characters`);
    if (
      Object.hasOwn(entry, "allowWhisper") &&
      (typeof entry.allowWhisper !== "boolean" || word === undefined)
    )
      fail(code, `${at}.allowWhisper`, "expected a boolean on a fastening with a word");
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
      ...(alternateKeys && { alternateKeys }),
      ...(word !== undefined && { word }),
      ...(entry.allowWhisper === true && { allowWhisper: true }),
      withstands,
      fastened: entry.fastened !== false,
      ...(entry.sealed === true && { sealed: true as const }),
    };
  });
}

export const fastenings: GameSubject<"fastenings"> = {
  order: 140,
  parse: (value, path, { visitor }) => parseFastenings(value, path, visitor),
};
