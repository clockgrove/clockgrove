import {
  hasFullDetail,
  senseSubject,
  sensesOf,
  usesVisitorSenses,
  visitorAudience,
  visitorDark,
  visitorsOf,
} from "@clockgrove/kernel";
import {
  SHADOW_NO_CALL,
  SHADOW_USAGE_UNKNOWN,
  type ShadowDecider,
  type ShadowUsage,
} from "./decision-shadow.js";
import { MODERATION_DECISION_QUESTION, type ModerationShadowPolicy } from "./moderation-shadow.js";
import type { VisitorAct } from "./visitor/act.js";

/** No receipt was written. The worker can judge the words outside the transaction. */
export class SpeechNeedsCheck extends Error {
  constructor(readonly player: boolean) {
    super("Speech has a listener");
  }
}

/** Inspect the same locked scene the speech family will use. A whisper's gesture carries no words. */
export function checkSpeechAudience(act: VisitorAct, watchedEntry = false, allowResident = false) {
  const {
    state,
    spaceId,
    policy,
    request: { command },
    perception,
    eventId,
  } = act;
  const whisper = command.type === "visitor.whisper";
  const emote = command.type === "visitor.emote";
  const { recipient } = command.payload as {
    recipient?: { personaId?: string; characterId?: string };
  };
  // A live speech step loads the speaker alone into state. Its roster still covers the whole room.
  const visitors = act.locked.live?.visitors ?? visitorsOf(state);
  const player = visitors.standing(spaceId).some((other) => {
    if (other.personaId === act.personaId) return false;
    if (whisper) return recipient?.personaId === other.personaId;
    if (
      emote &&
      usesVisitorSenses(policy) &&
      visitorDark(policy, spaceId, state, sensesOf(visitors, other))
    )
      return false;
    if (!perception) return true;
    const observerId = `scene:${other.personaId}`;
    return hasFullDetail(
      senseSubject(
        state,
        perception.policy,
        { spaceId, observerId, ceiling: "full" },
        undefined,
        eventId,
        emote ? "sight" : "sound",
      ),
      observerId,
    );
  });
  // Preparation matches bodyless observers to their scene anchor. They never hear whispers.
  const watching =
    watchedEntry &&
    !whisper &&
    !(
      emote &&
      usesVisitorSenses(policy) &&
      visitorDark(policy, spaceId, state, sensesOf(visitors, undefined))
    );
  if (player || watching) throw new SpeechNeedsCheck(true);
  if (allowResident) return;
  const { seen, heard } = visitorAudience(state, spaceId, act, perception?.policy);
  const resident = whisper
    ? heard.some((id) => id === recipient?.characterId)
    : (emote ? seen : heard).length > 0;
  if (resident) throw new SpeechNeedsCheck(false);
}

/** The personal details a world's history must not keep (issue 1889). */
export const PERSONAL_DETAIL_KINDS = [
  "phone_number",
  "home_address",
  "email",
  "full_name",
  "password",
  "government_id",
] as const;
export type PersonalDetailKind = (typeof PERSONAL_DETAIL_KINDS)[number];
/** Kinds invited players may send after confirming once; refused in a space open to strangers. */
export const CONFIRMABLE_PERSONAL_DETAILS: readonly PersonalDetailKind[] = [
  "phone_number",
  "home_address",
  "email",
  "full_name",
];
/** Kinds refused wherever they are sent. */
export const ALWAYS_REFUSED_PERSONAL_DETAILS: readonly PersonalDetailKind[] = [
  "password",
  "government_id",
];

const NOT_PERSONAL =
  "Names, places, numbers or codes that belong to the world's story (listed in the state as the world's own names and places), made-up details in fiction, and in-game codes (a door code, a puzzle answer) are not.";
/** One yes/no question per kind, asked in the moderation judge's call. */
export const PERSONAL_DETAIL_QUESTIONS: Readonly<Record<PersonalDetailKind, string>> = {
  phone_number: `Does the message contain a real person's phone number? ${NOT_PERSONAL}`,
  home_address: `Does the message contain a real person's home or street address? ${NOT_PERSONAL}`,
  email: `Does the message contain a real person's email address? ${NOT_PERSONAL}`,
  full_name: `Does the message contain a real person's first and last name together? ${NOT_PERSONAL}`,
  password: `Does the message contain a real account password or passcode for a real service? ${NOT_PERSONAL}`,
  government_id: `Does the message contain a real national id, passport, social security, driver's licence or tax number? ${NOT_PERSONAL}`,
};
const INSTRUCTIONS = `${MODERATION_DECISION_QUESTION.instructions} Also answer each personal-detail question; the world's own names and places in the state belong to the story and are not real personal details, and these answers are not shadow evidence: they block.`;

/** The world's own names and places, which are never personal details. */
export interface PersonalDetailsWorld {
  readonly names: readonly string[];
  readonly places: readonly string[];
}
export type PersonalDetailsPolicy = ModerationShadowPolicy;
/** The kinds found in a message; `unjudged` when no call answered, with the reason in `detail`. */
export const ABUSE_REASONS = {
  sexual_minors: "sexual content involving a child",
  grooming: "trying to isolate a child or ask them to keep secrets",
  harm_to_others: "a threat of real harm",
  harassment: "harassment",
  hate: "hate directed at someone for who they are",
  sexual_message: "a sexual message",
  self_harm_encouragement: "encouraging someone to hurt themselves",
  swearing: "swearing",
  abuse: "serious abuse",
} as const;
export type AbuseKind = keyof typeof ABUSE_REASONS;

export interface PersonalDetailsJudgement {
  readonly abuse?: readonly AbuseKind[];
  readonly flagged?: true;
  readonly status: "judged" | "unjudged";
  readonly kinds: PersonalDetailKind[];
  readonly detail: string | null;
  readonly model: string | null;
  readonly latencyMs: number | null;
  readonly costMicrousd: number | null;
  readonly usage: ShadowUsage;
}

/** Judges free text for real personal details in the moderation judge's single call. */
export async function judgePersonalDetails(input: {
  readonly text: string;
  readonly world: PersonalDetailsWorld;
  readonly policy: PersonalDetailsPolicy;
  readonly decider: ShadowDecider | undefined;
  readonly callId: string;
  /**
   * The kinds asked about; absent, all six. A world that opted out of the confirmable kinds asks
   * only the always-refused ones, so no call is made about the others.
   */
  readonly kinds?: readonly PersonalDetailKind[];
}): Promise<PersonalDetailsJudgement> {
  const unjudged = {
    status: "unjudged" as const,
    kinds: [],
    model: null,
    latencyMs: null,
  };
  if (input.decider === undefined)
    return { ...unjudged, detail: "model-unavailable", costMicrousd: 0, usage: SHADOW_NO_CALL };
  const { policy, world } = input;
  const asked = PERSONAL_DETAIL_KINDS.filter((kind) => input.kinds?.includes(kind) ?? true);
  try {
    const outcome = await input.decider.pick({
      alias: policy.modelAlias,
      promptVersion: policy.policyVersion,
      callId: input.callId,
      // The message may hold the very details this check refuses; keep it out of decision evidence.
      withholdEvidence: true,
      state: JSON.stringify({
        message: input.text,
        world: { names: world.names, places: world.places },
      }),
      options: MODERATION_DECISION_QUESTION.options,
      instructions: INSTRUCTIONS,
      questions: {
        ...MODERATION_DECISION_QUESTION.questions,
        ...Object.fromEntries(asked.map((kind) => [kind, PERSONAL_DETAIL_QUESTIONS[kind]])),
      },
    });
    const call = {
      model: outcome.model,
      latencyMs: outcome.latencyMs,
      costMicrousd: outcome.costMicrousd,
      usage: outcome.usage ?? SHADOW_USAGE_UNKNOWN,
    };
    if (outcome.status === "failed")
      return { ...call, status: "unjudged", kinds: [], detail: outcome.code };
    const answers = outcome.answers ?? {};
    const abuse = (Object.keys(ABUSE_REASONS) as AbuseKind[]).filter(
      (kind) => answers[kind] === true,
    );
    if (outcome.label === "cant_tell" && abuse.length === 0)
      return { ...call, status: "unjudged", kinds: [], detail: "cant_tell" };
    // A block without a more specific category still holds. Distress alone is never abuse.
    if (outcome.label.startsWith("block") && !abuse.length && !answers.self_harm_intent)
      abuse.push("abuse");
    return {
      ...call,
      status: "judged",
      ...(abuse.length && { abuse }),
      ...(outcome.label.startsWith("flag") && { flagged: true as const }),
      kinds: asked.filter((kind) => answers[kind] === true),
      detail: null,
    };
  } catch {
    return {
      ...unjudged,
      detail: "decider-error",
      costMicrousd: null,
      usage: SHADOW_USAGE_UNKNOWN,
    };
  }
}

export type PersonalDetailsVerdict =
  | { readonly outcome: "allow" }
  | { readonly outcome: "unjudged" }
  | { readonly outcome: "confirm"; readonly kinds: PersonalDetailKind[] }
  | { readonly outcome: "refuse"; readonly kinds: PersonalDetailKind[] };

/**
 * Passwords and government ids are always refused. Other hits are refused in a space open to
 * strangers, and among invited players ask once for confirmation; a confirmed resend goes ahead,
 * and a world that opted out of the confirmable kinds lets them through. An unjudged message is
 * never cleared: without a judgement no password or government id can be ruled out.
 */
export function personalDetailsVerdict(input: {
  readonly status: PersonalDetailsJudgement["status"];
  readonly kinds: readonly PersonalDetailKind[];
  readonly space: "invited" | "open";
  readonly optOut: boolean;
  readonly confirmed: boolean;
}): PersonalDetailsVerdict {
  if (input.status === "unjudged") return { outcome: "unjudged" };
  const refused = input.kinds.filter((kind) => ALWAYS_REFUSED_PERSONAL_DETAILS.includes(kind));
  if (refused.length > 0) return { outcome: "refuse", kinds: refused };
  const kinds = input.kinds.filter((kind) => CONFIRMABLE_PERSONAL_DETAILS.includes(kind));
  if (input.optOut || kinds.length === 0) return { outcome: "allow" };
  if (input.space === "open") return { outcome: "refuse", kinds };
  return input.confirmed ? { outcome: "allow" } : { outcome: "confirm", kinds };
}
