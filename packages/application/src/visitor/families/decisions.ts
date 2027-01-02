import { residentActs, witnessedSpeech } from "@clockgrove/kernel";
import { refused, type VisitorAct } from "../act.js";
import { VISITOR_COMMONS, VISITOR_DECISION, VISITOR_SPEECH } from "../events.js";
import type { VisitorFamily } from "../family.js";
import { dialogue } from "../handling.js";
import { lessonResults } from "../lesson-results.js";
import { offer, offersFrom } from "../offers.js";
import { holdsOnly, isRecord, joined } from "../reading.js";
import { perceivedSpeech } from "../speaking.js";

declare module "../family.js" {
  interface VisitorFamilies {
    decisions: { readonly encounter: string };
  }
}
function available(act: VisitorAct) {
  return residentActs(act.policy, act.current, act, act.perception?.policy);
}
export const decisionsFamily: VisitorFamily<"decisions"> = {
  id: "decisions",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_DECISION],
  perceived: true,
  decode({ payload }) {
    const { action } = payload;
    if (
      holdsOnly(payload, "action") &&
      isRecord(action) &&
      action.kind === "encounter" &&
      Object.keys(action).length === 2 &&
      typeof action.label === "string"
    )
      return joined({ encounter: action.label });
    return undefined;
  },
  offers: offersFrom(({ act }) => {
    return available(act).map((action) => offer(action, action.label, VISITOR_COMMONS, { action }));
  }),
  run(act, { encounter }) {
    if (!available(act).some((one) => one.label === encounter))
      return refused({ code: "unavailable", reason: "That act is not available here." });
    const gesture = witnessedSpeech(
      { kind: "emote", text: encounter },
      act.spaceId,
      act.state,
      act.personaId,
      act.perception?.policy,
      act,
    );
    const append = act.append(
      VISITOR_SPEECH,
      {
        ...gesture,
        ...(act.perception && { dialogue: dialogue(act) }),
      },
      { receipt: { actText: lessonResults.encounter(gesture.text) } },
    );
    return append.outcome === "committed" ? perceivedSpeech(act, gesture, append) : append;
  },
};
