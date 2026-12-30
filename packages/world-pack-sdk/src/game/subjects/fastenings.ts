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

import { checkGroup, fail, isFaulty, type Report, readAll, readEntries } from "../../errors.js";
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
  tell: Report = fail,
): Fastening[] {
  if (!Array.isArray(value) || !value.length) fail(code, path, "expected a nonempty array");
  const entities = new Set(visitor.entities.map((item) => item.id));
  const ids = new Set<string>();
  const places = new Set<string>();
  return readEntries(tell, value, (raw, i, report): Fastening => {
    const attempt = <T>(read: () => T) => checkGroup(report, read);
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
      report,
    );
    const words = (key: string) =>
      Object.hasOwn(entry, key) ? attempt(() => text(entry[key], `${at}.${key}`, code)) : undefined;
    const id = words("id") ?? "";
    if (ids.has(id)) report(code, `${at}.id`, "duplicate fastening");
    if (id) ids.add(id);
    const kind = FASTENING_KINDS.find((name) => name === entry.kind);
    if (!kind) report(code, `${at}.kind`, `expected one of ${FASTENING_KINDS.join(", ")}`);
    function readPlace(): { on: FasteningPlace; doors: string[] } {
      if (!isRecord(entry.on)) fail(code, `${at}.on`, "expected an exit or an entity");
      if (Object.hasOwn(entry.on, "entityId")) {
        const place = exact(entry.on, ["entityId"], [], `${at}.on`, code);
        const entityId = text(place.entityId, `${at}.on.entityId`, code);
        if (!entities.has(entityId)) fail(code, `${at}.on.entityId`, "unknown entity");
        return { on: { entityId }, doors: [`thing\n${entityId}`] };
      }
      const place = exact(entry.on, ["spaceId", "exit"], [], `${at}.on`, code);
      const spaceId = text(place.spaceId, `${at}.on.spaceId`, code);
      const space = visitor.spaces.find((item) => item.id === spaceId);
      if (!space) fail(code, `${at}.on.spaceId`, "unknown space");
      const exit = text(place.exit, `${at}.on.exit`, code);
      const way = space.exits.find((item) => item.name === exit);
      if (!way) {
        if (!isFaulty(space)) fail(code, `${at}.on.exit`, "unknown exit");
        return { on: { spaceId, exit }, doors: [] };
      }
      const back = returnExit(visitor.spaces, spaceId, exit);
      return {
        on: { spaceId, exit },
        doors: [`exit\n${spaceId}\n${exit}`, ...(back ? [`exit\n${way.to}\n${back}`] : [])],
      };
    }
    const { on, doors } = attempt(readPlace) ?? { on: undefined, doors: [] };
    if (doors.some((door) => places.has(door)))
      report(code, `${at}.on`, "already fastened by another fastening");
    for (const door of doors) places.add(door);
    const to = words("to");
    if (to !== undefined) {
      if (on && !("entityId" in on)) report(code, `${at}.to`, "only a thing is held to another");
      else if (!entities.has(to) || to === on?.entityId) report(code, `${at}.to`, "unknown entity");
      if (kind && kind !== "chain" && kind !== "nail" && kind !== "lock")
        report(code, `${at}.kind`, "a thing is held to another by a chain, nail or lock");
    } else if (!Object.hasOwn(entry, "to") && (kind === "chain" || kind === "nail")) {
      if (on && "entityId" in on)
        report(code, `${at}.to`, "a chain or nail holds a thing to another");
    }
    const keyId = words("keyId");
    if (keyId !== undefined && !entities.has(keyId)) report(code, `${at}.keyId`, "unknown entity");
    function readAlternates() {
      if (
        !Object.hasOwn(entry, "keyId") ||
        !Array.isArray(entry.alternateKeys) ||
        !entry.alternateKeys.length
      )
        fail(code, at + ".alternateKeys", "expected additional keys alongside keyId");
      const seen = new Set([keyId]);
      return readAll(report, entry.alternateKeys, (value, j) => {
        const path = at + ".alternateKeys[" + j + "]";
        const key = text(value, path, code);
        if (!entities.has(key) || seen.has(key)) fail(code, path, "expected a distinct key entity");
        seen.add(key);
        return key;
      });
    }
    const alternateKeys = Object.hasOwn(entry, "alternateKeys")
      ? attempt(readAlternates)
      : undefined;
    const word = words("word");
    if (word !== undefined && (word.length > WORD_LIMIT || /[\r\n\u2028\u2029]/u.test(word)))
      report(code, `${at}.word`, `expected one line of at most ${WORD_LIMIT} characters`);
    if (
      Object.hasOwn(entry, "allowWhisper") &&
      (typeof entry.allowWhisper !== "boolean" || !Object.hasOwn(entry, "word"))
    )
      report(code, `${at}.allowWhisper`, "expected a boolean on a fastening with a word");
    const withstands = attempt(() =>
      nonNegativeInteger(entry.withstands, `${at}.withstands`, code),
    );
    if (withstands === 0) report(code, `${at}.withstands`, "expected a positive integer");
    if (Object.hasOwn(entry, "fastened") && typeof entry.fastened !== "boolean")
      report(code, `${at}.fastened`, "expected a boolean");
    if (Object.hasOwn(entry, "sealed")) {
      if (entry.sealed !== true)
        report(code, `${at}.sealed`, "expected true; omit sealed otherwise");
      if (!Object.hasOwn(entry, "keyId"))
        report(code, `${at}.keyId`, "a sealed fastening needs its key");
      if (word !== undefined) report(code, `${at}.word`, "only its key opens a sealed fastening");
    }
    return {
      id,
      kind: kind ?? "lock",
      on: on ?? { entityId: "" },
      ...(to !== undefined && { to }),
      ...(keyId !== undefined && { keyId }),
      ...(alternateKeys && { alternateKeys }),
      ...(word !== undefined && { word }),
      ...(entry.allowWhisper === true && { allowWhisper: true }),
      withstands: withstands ?? 1,
      fastened: entry.fastened !== false,
      ...(entry.sealed === true && { sealed: true as const }),
    };
  });
}

export const fastenings: GameSubject<"fastenings"> = {
  order: 140,
  parse: (value, path, { visitor }) => parseFastenings(value, path, visitor),
};
