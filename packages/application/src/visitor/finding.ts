import { decodeOpaqueId, type ObjectId } from "@clockgrove/contracts";
import { characterHolder, isCharacter, personaHolder } from "@clockgrove/domain";
import {
  personNamed,
  resolveVisitorTarget,
  usesVisitorHandles,
  type VisitorMap,
} from "@clockgrove/kernel";
import type { VisitorAct } from "./act.js";
import type { VisitorScene } from "./offers.js";

/** Resolve both public operands before ownership checks, giving a lit group precedence. */
export function findOperands(
  act: Pick<VisitorAct, "current" | "spaceId" | "personaId" | "senses"> & {
    readonly policy: VisitorMap;
  },
  first: ObjectId,
  other?: ObjectId,
) {
  const { policy, current } = act;
  if (!usesVisitorHandles(policy)) return { ok: true, first, other } as const;
  const found = resolveVisitorTarget(policy, current, act, first);
  const second =
    other === undefined ? undefined : resolveVisitorTarget(policy, current, act, other);
  if (second && !second.ok && second.code === "group") return second;
  if (!found.ok) return found;
  if (second && !second.ok) return second;
  return { ok: true, first: found.objectId, other: second?.objectId } as const;
}

/** Whoever a visitor names by a persona or a character's handle; undefined for nobody they know of. */
export function findPerson(act: VisitorAct, id: string) {
  const { policy, current, state } = act;
  const named = personNamed(state, id);
  if (named?.kind === "persona" || !usesVisitorHandles(policy)) return named;
  const found = resolveVisitorTarget(policy, current, act, id);
  return found.ok ? personNamed(state, found.objectId) : undefined;
}

/** Everyone else in a scene who may do something with its visitor, by the name each is asked by. */
export const othersIn = ({ people, things, personaId }: VisitorScene) => [
  ...people.flatMap(({ id, name }) =>
    id === personaId
      ? []
      : [{ id, name, person: personaHolder(decodeOpaqueId(id, "WorldPersonaId")) }],
  ),
  ...things.flatMap(({ id, name, entity }) =>
    isCharacter(entity) ? [{ id, name, person: characterHolder(entity.objectId) }] : [],
  ),
];
