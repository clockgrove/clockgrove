import { fail } from "../../errors.js";
import { exact, nonNegativeInteger, text } from "../../validation/shape.js";
import type { VisitorPolicy } from "../../visitor-policy.js";
import { code } from "../parsing.js";
import type { GameSubject } from "../subject.js";

/** The kinds of part a structure is built of. */
export const PART_KINDS = ["post", "beam", "panel", "floor", "door"] as const;
export type PartKind = (typeof PART_KINDS)[number];

/** Decision (#1959): "a few dozen parts", with room for a 40-part building. */
export const STRUCTURE_PARTS = 64;

/** One part of a structure: a visitor-policy thing, what holds it up and what it bears. */
export interface StructurePart {
  readonly id: string;
  readonly part: PartKind;
  /** The parts that carry its weight; none, it stands on the ground. */
  readonly restsOn: readonly string[];
  /** The parts it hangs from when nothing it rests on still stands. */
  readonly joinedTo: readonly string[];
  /** The load in grams it bears on top of its own mass. */
  readonly bears: number;
}

declare module "../subject.js" {
  interface PrivateGameRules {
    /** Parts that hold each other up; take one away and what it carried may fall. */
    readonly structure?: readonly StructurePart[];
  }
}

/**
 * `game.structure`: at most `STRUCTURE_PARTS` parts, each a listed entity at most once, resting on
 * and joined to other parts of the structure only, with nothing holding itself up through others.
 */
export function parseStructure(
  value: unknown,
  path: string,
  visitor: Pick<VisitorPolicy, "entities">,
): StructurePart[] {
  if (!Array.isArray(value) || !value.length) fail(code, path, "expected a nonempty array");
  if (value.length > STRUCTURE_PARTS) fail(code, path, `expected at most ${STRUCTURE_PARTS} parts`);
  const entities = new Set(visitor.entities.map((item) => item.id));
  const ids = value.map((raw, i) => {
    const entry = exact(
      raw,
      ["id", "part", "bears"],
      ["restsOn", "joinedTo"],
      `${path}[${i}]`,
      code,
    );
    return text(entry.id, `${path}[${i}].id`, code);
  });
  const parts = value.map((raw, i): StructurePart => {
    const at = `${path}[${i}]`;
    const entry = raw as Record<string, unknown>;
    const id = ids[i]!;
    if (!entities.has(id)) fail(code, `${at}.id`, "unknown entity");
    if (ids.indexOf(id) !== i) fail(code, `${at}.id`, "duplicate part");
    const part = PART_KINDS.find((kind) => kind === entry.part);
    if (!part) fail(code, `${at}.part`, `expected one of ${PART_KINDS.join(", ")}`);
    const list = (name: "restsOn" | "joinedTo") => {
      const raw = entry[name] ?? [];
      if (!Array.isArray(raw)) fail(code, `${at}.${name}`, "expected an array of part ids");
      return raw.map((other, k) => {
        const ref = text(other, `${at}.${name}[${k}]`, code);
        if (!ids.includes(ref) || ref === id) fail(code, `${at}.${name}[${k}]`, "unknown part");
        if (raw.indexOf(other) !== k) fail(code, `${at}.${name}[${k}]`, "duplicate part");
        return ref;
      });
    };
    const bears = nonNegativeInteger(entry.bears, `${at}.bears`, code);
    return { id, part, restsOn: list("restsOn"), joinedTo: list("joinedTo"), bears };
  });
  // Nothing holds itself up: following what holds each part never comes back to it.
  const byId = new Map(parts.map((part) => [part.id, part]));
  const done = new Set<string>();
  const visit = (id: string, trail: readonly string[]) => {
    if (done.has(id)) return;
    if (trail.includes(id)) fail(code, path, `part ${id} holds itself up`);
    const part = byId.get(id)!;
    for (const next of [...part.restsOn, ...part.joinedTo]) visit(next, [...trail, id]);
    done.add(id);
  };
  for (const part of parts) visit(part.id, []);
  return parts;
}

export const structure: GameSubject<"structure"> = {
  order: 150,
  parse: (value, path, { visitor }) => parseStructure(value, path, visitor),
};
