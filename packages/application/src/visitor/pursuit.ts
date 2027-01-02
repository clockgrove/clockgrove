import { type VisitorIdentity, visitorKey, type WorldState } from "@clockgrove/domain";
import { followBinding, pursuersOf, pursuitSignals } from "@clockgrove/kernel";
import type { JournalEventDraft } from "../journal.js";
import type { VisitorAct } from "./act.js";
import { causedEvents } from "./causing.js";
import { VISITOR_SENSE, VISITOR_SPEECH, VISITOR_TRANSITION } from "./events.js";
import { decodeVisitorSound, decodeVisitorSpeech, VISITOR_SOUND } from "./families.list.js";
import type { InstalledVisitorPolicy } from "./family.js";
import { isRecord } from "./reading.js";
import { decodeVisitorTransition } from "./transitions.js";

export type PursuitAct = Pick<
  VisitorAct,
  "policy" | "state" | "behavior" | "attribution" | "commandId" | "perception"
> & { readonly actor: VisitorIdentity };

/** What an act's record says of who may go after its visitor, in a world where any character does. */
export function pursuedBy(
  facts: InstalledVisitorPolicy["facts"],
  act: PursuitAct,
): { readonly pursuit?: PursuitAct } {
  if (!pursuersOf(act.policy).length) return {};
  return { pursuit: { ...act, policy: { ...act.policy, ...(facts && { facts }) } } };
}

/** Whom a declared departure took out of play, in the state it left. */
function removedBy({ type, payload }: JournalEventDraft, next: WorldState): string | undefined {
  if (type !== "visitor.standing" || !isRecord(payload) || payload.mode !== "out") return undefined;
  const body = next.visitors?.find((one) => followBinding(one) === payload.departure);
  return body && visitorKey(body);
}

/** Use the settled audience and placement of this act. Private hearings never supply a new cue. */
export function pursuitEvents(
  hunt: PursuitAct,
  next: WorldState,
  events: readonly JournalEventDraft[],
) {
  const { actor, policy, perception } = hunt;
  const key = visitorKey(actor);
  const body = next.visitors?.find((body) => visitorKey(body) === key);
  const source =
    events.find((event) => event.type === VISITOR_SOUND) ??
    events.find((event) =>
      [VISITOR_TRANSITION, VISITOR_SENSE, VISITOR_SPEECH].includes(event.type),
    ) ??
    // The marker of a player who came back into play stands before their act.
    events.find(({ payload }) => !isRecord(payload) || payload.returned !== true)!;
  const heard = new Set<string>();
  if (source.type === VISITOR_SOUND) {
    const sound = decodeVisitorSound(source);
    for (const id of sound.witnesses) heard.add(id);
    // A distant sound guides a search but never identifies its maker to a rule or observer.
    for (const { actorId } of sound.faint) heard.add(actorId);
  } else if (source.type === VISITOR_SPEECH) {
    const speech = decodeVisitorSpeech(source);
    if (speech.kind === "say" && !speech.speakerActorId)
      for (const id of speech.witnesses) heard.add(id);
    if (speech.kind === "whisper" && speech.recipientActorId && !speech.recipientUnheard)
      heard.add(speech.recipientActorId);
  } else if (source.type === VISITOR_TRANSITION) {
    const transition = decodeVisitorTransition(source);
    if (transition.kind === "moved" && transition.laden)
      for (const id of transition.heardArrivals ?? []) heard.add(id);
  }
  return causedEvents(
    hunt,
    next,
    pursuitSignals(
      next,
      policy,
      {
        visitorKey: key,
        personaId: actor.personaId,
        spaceId: body?.spaceId ?? undefined,
        coverId: body?.coverId,
        heard,
        removed: removedBy(source, next),
        died: body?.needs?.diedBy !== undefined,
        cause: source.eventId,
      },
      perception?.policy,
    ),
  );
}
