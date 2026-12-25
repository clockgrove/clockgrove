import type { GuestLook } from "./family.js";

/** Whom `id` names as a receiver: a character or animal the look lists among its things, or a person. */
export const recipientOf = ({ things }: Pick<GuestLook, "things">, id: string) =>
  things.some((thing) => thing.id === id)
    ? { kind: "character", objectId: id }
    : { kind: "persona", personaId: id };
