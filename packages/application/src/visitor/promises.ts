import { findEntity } from "@clockgrove/domain";
import { bodyKind, mannerOf, spokenFastenings, witnessedSpeech } from "@clockgrove/kernel";
import type { ControlRecord } from "../world-command/record.js";
import type { VisitorAct } from "./act.js";
import { causedEvents, followed } from "./causing.js";
import { dialogue } from "./handling.js";

/** Only a gift the resident perceived earns the return. A requested pickup also
 * records a give, but the recipient is then the one who picked the thing up. */
export function keepPromise(act: VisitorAct, record: ControlRecord): ControlRecord {
  const movement = record.movement;
  if (!movement) return record;
  const { action, witnesses, feltBy, asked } = movement.payload;
  if (action.kind !== "give" || action.hold || action.recipient.kind !== "character") return record;
  const id = action.recipient.objectId;
  const promise = mannerOf(act.policy, id)?.promise;
  if (
    !promise ||
    asked === id ||
    act.state.keptPromises?.includes(id) ||
    (feltBy !== id && !witnesses.includes(id))
  )
    return record;
  const state = record.changed ?? movement.next;
  const gift = findEntity(state.entities, action.objectId);
  if (!gift || (promise.want !== gift.objectId && promise.want !== bodyKind(gift))) return record;
  const speech = witnessedSpeech(
    { kind: "say", text: promise.kept, speakerActorId: id },
    act.spaceId,
    state,
    act.personaId,
    act.perception?.policy,
    act,
  );
  const opening = spokenFastenings(act.policy, state, act.spaceId, speech);
  const events = opening && causedEvents(act, state, [opening]);
  return {
    ...record,
    movement: { ...movement, payload: { ...movement.payload, keptPromise: true } },
    promisedSpeech: { ...speech, ...(act.perception && { dialogue: dialogue(act, id) }) },
    ...(events && {
      changed: followed(state, events),
      lifecycle: [...(record.lifecycle ?? []), ...events],
    }),
  };
}
