import { decodeOpaqueId, type ObjectId, type SpaceId } from "@clockgrove/contracts";
import { personOf } from "@clockgrove/domain";
import {
  actingHolder,
  EXAMINATION_SENSES,
  type ExaminationSense,
  examineThing,
  examiningWitnesses,
  knownWays,
  perceiveVisitorSpeech,
  type SpeechSource,
  validSpeechText,
  visitorActHidden,
  visitorRoomSight,
  visitorSpace,
  wayDoor,
} from "@clockgrove/kernel";
import type { StoredEvent } from "../../journal-reader.js";
import { computePayloadHash } from "../../journal-verification.js";
import { PartitionStateIntegrityError } from "../../partition-state.js";
import type { WorldCommandAppend } from "../../world-command/types.js";
import { refused, withPerceptions } from "../act.js";
import { causedEvents, followed } from "../causing.js";
import type { VisitorFamily } from "../family.js";
import { offer, offersFrom } from "../offers.js";
import { holdsOnly, isRecord, isStringArray, joined, textsIn } from "../reading.js";
import { atRecordedTime } from "../recorded.js";
import { witnessIds } from "../transitions.js";

/** Looking closely at a thing: its plain facts, by the senses and know-how of whoever looks. */
export const VISITOR_EXAMINE = "visitor.examine";
export const VISITOR_EXAMINED = "visitor.examined";

declare module "../family.js" {
  interface VisitorFamilies {
    examining: { readonly examine: { readonly target: string; readonly sense?: ExaminationSense } };
  }
}

/** That a player looked closely at a thing, and who saw it. What they learned is theirs alone. */
export interface VisitorExamined {
  readonly objectId: ObjectId;
  readonly spaceId: SpaceId;
  readonly witnesses: readonly string[];
}

export function decodeVisitorExamined(
  event: Pick<StoredEvent, "payload" | "payloadHash"> | object,
): VisitorExamined {
  const { payload, payloadHash } = event as { payload?: unknown; payloadHash?: unknown };
  if (
    !isRecord(payload) ||
    Object.keys(payload).length !== 3 ||
    !isStringArray(payload.witnesses) ||
    computePayloadHash(payload) !== payloadHash
  )
    throw new PartitionStateIntegrityError("malformed-document");
  return {
    objectId: decodeOpaqueId(payload.objectId, "ObjectId"),
    spaceId: decodeOpaqueId(payload.spaceId, "SpaceId"),
    witnesses: witnessIds(payload.witnesses),
  };
}

/** Command and inspection surfaces never carry who saw it, nor the thing's own id. */
export function examinedReceipt(event: StoredEvent): StoredEvent {
  const payload = {};
  return { ...event, payload, payloadHash: computePayloadHash(payload) };
}

/** Who perceives a recorded examination: those who saw it, each told which thing it was of. */
const seenBy = (
  { objectId, spaceId, witnesses }: VisitorExamined,
  eventId: string,
  commandId: string,
): SpeechSource => ({
  type: VISITOR_EXAMINED,
  eventId,
  commandId,
  spaceId,
  targetId: objectId,
  observers: witnesses.map((observerId) => ({
    observerId,
    modality: "sight",
    reasonCode: "space-contents",
  })),
});

export const examiningFamily: VisitorFamily<"examining"> = {
  id: "examining",
  commands: [VISITOR_EXAMINE],
  events: [VISITOR_EXAMINED],
  perceivedEvents: [VISITOR_EXAMINED],
  perceived: true,
  decode({ payload }) {
    const { target } = payload;
    if (!validSpeechText(target)) return;
    if (holdsOnly(payload, "target")) return joined({ examine: { target } });
    const sense = EXAMINATION_SENSES.find((choice) => choice === payload.sense);
    return sense && holdsOnly(payload, "target", "sense")
      ? joined({ examine: { target, sense } })
      : undefined;
  },
  offers: offersFrom(
    ({ perceived: things, people, personaId, place, policy, state, spaceId, act }) => {
      const { visible } = visitorRoomSight(policy, spaceId, state, act.senses);
      const room = visitorSpace(policy, spaceId);
      const ways = (room ? knownWays(policy, room, undefined, visible) : []).map(({ name }) => ({
        id: `way:${name}`,
        name,
      }));
      const targets = [
        ...things,
        { id: "here", name: place.name },
        ...(visible ? people.filter((person) => person.id !== personaId) : []),
      ];
      const map = { ...policy, ...(act.installed.facts && { facts: act.installed.facts }) };
      const choices = targets.flatMap(({ id: target, name }) => {
        const result = examineThing(
          map,
          act.current,
          { ...act, person: actingHolder(act) },
          target,
        );
        if (!result.ok) return [];
        return result.choices.map((sense) => {
          const verb = sense === "look" ? "look at" : sense === "listen" ? "listen to" : sense;
          const listed = offer(
            { kind: "examine", target, sense },
            `${verb} ${name}`,
            VISITOR_EXAMINE,
            { target, sense },
          );
          return sense === "look" ? { ...listed, suggestion: true as const } : listed;
        });
      });
      return [
        {
          ...offer(
            { kind: "examine" },
            "look closely",
            VISITOR_EXAMINE,
            {},
            {
              target: {
                kind: "one",
                needed: true,
                says: "the place, person, way or thing they look closely at",
                of: [...targets, ...ways].map(({ id, name }) => ({
                  value: id,
                  says: name,
                  tells: `at ${name}`,
                  gives: { target: id },
                })),
              },
            },
          ),
          hint: "to inspect a way, place, person or thing, or read it",
          everywhere: true,
        },
        {
          ...offer({ kind: "examine", target: "here" }, "look around", VISITOR_EXAMINE, {
            target: "here",
          }),
          hint: "where am I, what is here, or look, listen or feel without naming a thing",
          everywhere: true,
        },
        ...choices,
        ...ways.map(({ id: target, name }) =>
          offer({ kind: "examine", target, sense: "look" }, `look along ${name}`, VISITOR_EXAMINE, {
            target,
            sense: "look",
          }),
        ),
      ];
    },
  ),
  reads({ payload }, { policy, anchor }) {
    const personas = [...textsIn(payload)];
    const room = anchor && visitorSpace(policy, anchor);
    const exit =
      room &&
      room.exits.find(({ name }) => payload.target === name || payload.target === `way:${name}`);
    const door = exit && wayDoor(exit);
    return { named: door ? [...personas, door.entityId] : personas, personas };
  },
  run(act, { examine }) {
    const { policy, installed, current, state, spaceId, personaId, senses, commandId } = act;
    const facts = installed.facts && { facts: installed.facts };
    const evidence: NonNullable<WorldCommandAppend["gameEvidence"]>[number][] = [];
    const looked = examineThing(
      { ...policy, ...facts },
      current,
      { ...act, person: actingHolder(act) },
      examine.target,
      examine.sense,
      policy.games?.length
        ? {
            thing: (thing) => evidence.push({ ...personOf(act), is: "sensed", thing }),
            sound: (sound) => evidence.push({ ...personOf(act), is: "sensed", sound }),
          }
        : undefined,
    );
    if (!looked.ok) return refused(looked);
    const recorded: VisitorExamined = {
      objectId: looked.objectId,
      spaceId,
      witnesses: examiningWitnesses(
        state,
        spaceId,
        personaId,
        visitorActHidden(state, spaceId, act, policy, senses),
        act.perception?.policy,
        policy,
      ),
    };
    const lifecycle = causedEvents(act, state, looked.learned ?? []);
    const append = act.append(VISITOR_EXAMINED, recorded, {
      ...(lifecycle.length > 0 && {
        lifecycle,
        changed: followed(state, lifecycle),
        remaining: act.locked.document.schedules,
      }),
      receipt: {
        examined: looked.examined,
        ...(examine.sense === "listen" && { listening: true }),
        ...(looked.learned?.length && {
          learned: looked.learned.map((event) => event.payload.knowHow),
        }),
      },
    });
    const source = seenBy(recorded, act.eventId, commandId);
    return withPerceptions(
      act,
      { ...append, ...(evidence.length && { gameEvidence: evidence }) },
      state,
      (perceivers, options) => perceiveVisitorSpeech(state, source, perceivers, options),
    );
  },
  recover(event) {
    const source = seenBy(decodeVisitorExamined(event), event.eventId, event.commandId);
    return atRecordedTime(event, (state, policy, options) =>
      perceiveVisitorSpeech(state, source, policy, options),
    );
  },
  receipt: examinedReceipt,
};
