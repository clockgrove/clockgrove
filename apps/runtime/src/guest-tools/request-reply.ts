import type { GuestLook } from "./family.js";
import { type Fields, list, message } from "./schema.js";

/** Match only the addressee's visible offers. Keep opaque handles for the locked command. */
export function requestReplies(look: GuestLook, reply: Fields) {
  const matches = [...list(look.lifts), ...list(look.wayHelp)]
    .flatMap((request) => list(request.actions))
    .filter((choice) => Object.entries(reply).every(([field, value]) => choice[field] === value))
    .map((action) => ({ command: "commons", action }));
  if (reply.help || reply.objectId || reply.exit) return matches;
  const from = (id: unknown) => reply.personId === undefined || reply.personId === id;
  for (const gift of list(look.gifts)) {
    if (gift.incoming && from(gift.personId))
      matches.push({
        command: "mobility",
        action: { kind: reply.kind + "-gift", giftId: gift.id },
      });
  }
  const self = message(look.you)?.id;
  for (const hold of list(look.holdsFor)) {
    if (!hold.agreed && self && message(hold.helper)?.id === self && from(message(hold.asker)?.id))
      matches.push({
        command: "commons",
        action: { kind: reply.kind + "-hold", holdId: hold.holdId },
      });
  }
  return matches;
}
