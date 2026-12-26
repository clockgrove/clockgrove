import { PART_KINDS, STRUCTURE_PARTS, type StructurePart } from "@clockgrove/domain";

export { PART_KINDS, type PartKind, STRUCTURE_PARTS, type StructurePart } from "@clockgrove/domain";

import { fail } from "../../errors.js";
import { exact, nonNegativeInteger, text } from "../../validation/shape.js";
import type { VisitorPolicy } from "../../visitor-policy.js";
import { code } from "../parsing.js";
import type { GameSubject } from "../subject.js";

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
  visitor: Pick<VisitorPolicy, "entities"> &
    Partial<Pick<VisitorPolicy, "spaces" | "entrySpaceId">>,
): StructurePart[] {
  if (!Array.isArray(value) || !value.length) fail(code, path, "expected a nonempty array");
  if (value.length > STRUCTURE_PARTS) fail(code, path, `expected at most ${STRUCTURE_PARTS} parts`);
  const entities = new Set(visitor.entities.map((item) => item.id));
  const ids = value.map((raw, i) => {
    const entry = exact(
      raw,
      ["id", "part", "bears"],
      ["restsOn", "joinedTo", "build"],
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
    const support = { id, part, restsOn: list("restsOn"), joinedTo: list("joinedTo"), bears };
    if (entry.build === undefined) return support;
    const rawBuild = exact(entry.build, ["site", "interior"], [], `${at}.build`, code);
    const space = (key: "site" | "interior") => {
      const path = `${at}.build.${key}`;
      const room = text(rawBuild[key], path, code);
      if (!visitor.spaces?.some((s) => s.id === room)) fail(code, path, "unknown space");
      return room;
    };
    const site = space("site");
    const interior = space("interior");
    if (interior === site || interior === visitor.entrySpaceId)
      fail(code, `${at}.build.interior`, "expected a separate interior");
    return { ...support, build: { site, interior } };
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
