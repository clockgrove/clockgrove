import { ContractDecodeError } from "@clockgrove/contracts";
import { personOf } from "@clockgrove/domain";
import {
  burningSpaces,
  type decideLivingSense,
  heardStandingSounds,
  hidesVisitorItems,
  perceiveVisitorSpeech,
  resolveVisitorTarget,
  usableProperty,
  visitorBodySenses,
  visitorDiscoveryCandidates,
  witnessedSpeech,
} from "@clockgrove/kernel";
import { settling, type VisitorAct } from "../act.js";
import { senseFacts } from "../bodies.js";
import { VISITOR_HEARING, VISITOR_SENSE, VISITOR_SPEECH } from "../events.js";
import type { VisitorFamily } from "../family.js";
import { actThing, dialogue } from "../handling.js";
import { isLightSeen, perceiveLight } from "../lights.js";
import { already, offer, offersFrom } from "../offers.js";
import { holdsOnly, isRecord, joined, textsIn } from "../reading.js";
import { atRecordedTime } from "../recorded.js";
import { residentHearing } from "../senses.js";
import { perceivedSpeech } from "../speaking.js";

type SenseAction = Parameters<typeof decideLivingSense>[3];

declare module "../family.js" {
  interface VisitorFamilies {
    sensing: { readonly sense: SenseAction };
  }
}

function decodeSense(value: unknown): SenseAction {
  if (value && typeof value === "object" && "kind" in value) {
    const { kind } = value;
    const length = Object.keys(value).length;
    if (
      (kind === "listen" || kind === "touch" || kind === "smell" || kind === "taste") &&
      length === 1
    )
      return { kind };
    if (
      (kind === "light" || kind === "extinguish" || kind === "hide") &&
      length === 2 &&
      "target" in value &&
      typeof value.target === "string"
    )
      return { kind, target: value.target };
  }
  throw new ContractDecodeError("command.payload.action", "expected a visitor sense action");
}

/** What a close look is to whoever sees it: a gesture, which never says what the visitor found. */
const SEEN = {
  listen: "stops to listen.",
  touch: "feels around with their hands.",
  smell: "sniffs the air.",
  taste: "pauses to taste.",
} as const;

function smellAndTaste(act: VisitorAct) {
  if (!hidesVisitorItems(act.policy)) return [];
  const local = visitorDiscoveryCandidates(act.policy, act.current, act);
  return (["smell", "taste"] as const).flatMap((kind) =>
    (kind !== "smell" || visitorBodySenses(act.policy).includes("smell")) &&
    local?.some(({ item, rule }) => item.discoverBy === kind || rule?.actions?.includes(kind))
      ? [offer({ kind }, `${kind} here for something hidden`, VISITOR_SENSE, { action: { kind } })]
      : [],
  );
}

export const sensingFamily: VisitorFamily<"sensing"> = {
  id: "sensing",
  commands: [VISITOR_SENSE],
  events: [VISITOR_SENSE, VISITOR_HEARING, VISITOR_SPEECH],
  perceived: true,
  decode: ({ payload }) =>
    holdsOnly(payload, "action") ? joined({ sense: decodeSense(payload.action) }) : undefined,
  offers: offersFrom(({ perceived: things, act, words }) => [
    offer({ kind: "listen" }, "listen here for something hidden", VISITOR_SENSE, {
      action: { kind: "listen" },
    }),
    offer({ kind: "touch" }, "feel around here for something hidden", VISITOR_SENSE, {
      action: { kind: "touch" },
    }),
    ...smellAndTaste(act),
    ...things
      .filter(
        ({ item, loose, held, entity }) =>
          usableProperty(act.state, item, "cover") && loose && !held && !entity.heldBy,
      )
      .map(({ id, name, item }) => {
        const action = { kind: "hide", target: id };
        return offer(
          action,
          `hide ${usableProperty(act.state, item, "cover")} ${name}`,
          VISITOR_SENSE,
          { action },
        );
      }),
    ...things
      .filter(({ item }) => usableProperty(act.state, item, "light"))
      .flatMap(({ id, name, objectId, loose }) => {
        // A visible light inside a container cannot be operated. Neither
        // direction, nor their order in the question, should tell its state.
        const light = (kind: "light" | "extinguish", reason?: string) => {
          const action = { kind, target: id };
          const says = `${kind === "light" ? "light" : "put out"} ${name}`;
          return reason
            ? already(action, says, VISITOR_SENSE, reason)
            : offer(action, says, VISITOR_SENSE, { action });
        };
        if (words && !loose) {
          const reason = "That is out of reach.";
          return [light("light", reason), light("extinguish", reason)];
        }
        const burning = act.senses.burning.includes(objectId);
        const choices = [light(burning ? "extinguish" : "light")];
        if (words)
          choices.push(
            burning
              ? light("light", "It is already burning.")
              : light("extinguish", "It is not lit."),
          );
        return choices;
      }),
  ]),
  reads: ({ payload }) => ({ named: textsIn(payload) }),
  facts: {
    // Rule replay is given the position alone of what a visitor found: no rule may know it.
    [VISITOR_SENSE]: (state, event) =>
      event.payload === undefined ||
      isLightSeen(event) ||
      (isRecord(event.payload) && event.payload.kind === "door-seen")
        ? state
        : senseFacts(state, event),
  },
  recover(event) {
    if (isLightSeen(event)) return perceiveLight(event);
    const hearing = residentHearing(event);
    if (!hearing) return;
    const { observers, spaceId, remote, standingSound } = hearing;
    return atRecordedTime(event, (state, policy, options) =>
      perceiveVisitorSpeech(
        state,
        {
          eventId: event.eventId,
          commandId: event.commandId,
          type: event.type,
          spaceId,
          observers: observers.map((observerId) => ({
            observerId,
            modality: "sound",
            standingSound,
            reasonCode: remote ? "nearby-peer" : "space-contents",
            ...(remote && { faintlyIn: spaceId }),
          })),
        },
        policy,
        options,
      ),
    );
  },
  run(act, { sense }) {
    const { policy, spaceId, state, senses, personaId } = act;
    const settlement = {
      ...settling(act),
      action: sense,
      processes: act.behavior.policy.processes,
    };
    if ("target" in sense) {
      const found = resolveVisitorTarget(policy, act.current, act, sense.target);
      const subject = found.ok ? actThing(act, found.objectId) : "the object";
      const verb = { light: "lit", extinguish: "put out", hide: "hid behind" }[sense.kind];
      return act.append(VISITOR_SENSE, null, {
        settlement,
        receipt: { actText: `You ${verb} ${subject}.` },
      });
    }
    const seen = witnessedSpeech(
      { kind: "emote", text: SEEN[sense.kind] },
      spaceId,
      state,
      personaId,
      act.perception?.policy,
      act,
    );
    const heardSoundIds: string[] = [];
    const append = act.append(
      VISITOR_SPEECH,
      { ...seen, ...(act.perception && { dialogue: dialogue(act) }) },
      {
        settlement,
        ...(sense.kind !== "listen" && {
          receipt: {
            actText: {
              touch: "You felt around.",
              smell: "You sniffed the air.",
              taste: "You tasted the air.",
            }[sense.kind],
          },
        }),
        ...(sense.kind === "listen" && {
          receipt: {
            sounds: heardStandingSounds(
              policy,
              spaceId,
              new Set(burningSpaces(state, senses, policy)),
              state,
              policy.games?.length ? (id) => heardSoundIds.push(id) : undefined,
            ).map((sound) => sound.text),
          },
        }),
      },
    );
    return append.outcome === "committed"
      ? perceivedSpeech(act, seen, {
          ...append,
          gameEvidence: [
            ...(append.gameEvidence ?? []),
            ...heardSoundIds.map((sound) => ({ ...personOf(act), is: "sensed" as const, sound })),
          ],
        })
      : append;
  },
};
