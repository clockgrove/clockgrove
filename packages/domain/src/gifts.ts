import { z } from "zod";
import { DomainValidationError } from "./actor-process.js";
import { findEntity } from "./entity-list.js";
import { gameCharacterSeat, samePerson } from "./game-option.js";
import { type VisitorIdentity, visitorKey } from "./visitor-body.js";
import type { WorldState } from "./world.js";

const id = z.string().min(1);
const player = z.strictObject({ principalId: id, personaId: id, worldMembershipId: id });
const giftSchema = z.strictObject({
  id: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
  from: player,
  to: player,
  objectId: id,
  spaceId: id,
});
const schema = z.array(giftSchema).min(1);
type Gift = NonNullable<WorldState["gifts"]>[number];
// package-export
export type GiftFact = { kind: "gift"; action: "offer" | "decline" | "withdraw"; gift: Gift };
const factSchema = z.strictObject({
  kind: z.literal("gift"),
  action: z.enum(["offer", "decline", "withdraw"]),
  gift: giftSchema,
});
// package-export
export function giftFact(value: unknown): GiftFact | undefined {
  if (!value || typeof value !== "object" || !("kind" in value) || value.kind !== "gift") return;
  const result = factSchema.safeParse(value);
  return result.success ? (result.data as GiftFact) : undefined;
}

export function validateGifts(value: NonNullable<WorldState["gifts"]>) {
  schema.parse(value);
  const pairs = new Set(value.map((g) => JSON.stringify([visitorKey(g.from), visitorKey(g.to)])));
  if (
    pairs.size !== value.length ||
    new Set(value.map((g) => g.id)).size !== value.length ||
    value.some((g) => g.from.personaId === g.to.personaId)
  )
    throw new DomainValidationError("state.gifts", "invalid gift offers");
}
// A place can be loaded only in part. Only retire an offer for a row this act actually changed.
// package-export
export function remainingGifts(before: WorldState, after: WorldState): WorldState {
  if (!after.gifts) return after;
  if (before.entities === after.entities && before.visitors === after.visitors) return after;
  const bodies = new Map(after.visitors?.map((b) => [visitorKey(b), b]));
  const known = new Set(before.visitors?.map(visitorKey));
  const stays = (who: VisitorIdentity, space: string) => {
    if (samePerson(who, gameCharacterSeat(who.personaId))) {
      const actor = findEntity(after.entities, who.personaId);
      return actor ? actor.spaceId === space : !findEntity(before.entities, who.personaId);
    }
    const body = bodies.get(visitorKey(who));
    return body
      ? body.spaceId === space && !body.steppedOut && !body.needs?.diedBy
      : !known.has(visitorKey(who));
  };
  const gifts = after.gifts.filter(({ from, to, spaceId, objectId }) => {
    const thing = findEntity(after.entities, objectId);
    return (
      stays(from, spaceId) &&
      stays(to, spaceId) &&
      (thing
        ? samePerson(from, gameCharacterSeat(from.personaId))
          ? thing.heldBy?.kind === "character" && String(thing.heldBy.objectId) === from.personaId
          : thing.heldBy?.kind === "persona" && thing.heldBy.personaId === from.personaId
        : !findEntity(before.entities, objectId))
    );
  });
  if (gifts.length === after.gifts.length) return after;
  const { gifts: _, ...rest } = after;
  return gifts.length ? { ...rest, gifts } : rest;
}
