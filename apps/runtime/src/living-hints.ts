import type { gameHint } from "@clockgrove/kernel";
import { hintSpoilerDecision } from "@clockgrove/model-gateway";
import { reserveRefereeModelCall } from "@clockgrove/persistence";
import { hintKnowledge, knownNames } from "./hint-knowledge.js";
import type { SightedRead } from "./visitor-looks/family.js";
import type { WordsModel } from "./visitor-referee.js";

async function checkWords(read: SightedRead, text: string, words: WordsModel | undefined) {
  const { client, authorization, visitor, sight } = read;
  const knowledge = hintKnowledge(read);
  if (!knowledge || !sight.anchor) return false;
  if (!words) return knownNames(text, knowledge);
  const { seen, unseen } = knowledge;
  const decision = hintSpoilerDecision({ text, seen, unseen });
  const call = words.plan({
    action: text,
    callId: crypto.randomUUID(),
    attribution: {
      tenantId: authorization.tenantId,
      worldId: visitor.worldId,
      principalId: authorization.principalId,
      personaId: visitor.personaId,
      actorId: null,
      audience: { kind: "space", id: sight.anchor },
    },
    state: decision.state,
    questions: {
      spoiler: {
        ...decision.question,
        instructions:
          decision.question.instructions +
          " Answer yes also for any thing, place or person not accounted for by seen, including aliases, hidden identifiers and uncertain references.",
      },
    },
  });
  if (!call || "code" in call) return false;
  const ceiling = Math.max(1, Math.ceil(call.ceilingMicrousd));
  if (!(await reserveRefereeModelCall(client, authorization, visitor, ceiling))) return false;
  const answer = await call.send();
  return answer.status === "completed" && decision.reveals(answer.labels.spoiler ?? "") === false;
}

async function safe(read: SightedRead, text: string, model?: () => WordsModel | undefined) {
  try {
    return await checkWords(read, text, model?.());
  } catch {
    // Configuration, reservation and provider failures all withhold the candidate.
    return false;
  }
}

/** Keep both the candidate and the judgement inside the visitor read. */
export async function screenedHint(
  read: SightedRead,
  candidate: ReturnType<typeof gameHint>,
  model?: () => WordsModel | undefined,
) {
  if (!candidate.ok) {
    if (!("fallback" in candidate)) return candidate;
    const { fallback, ...refusal } = candidate;
    return (await safe(read, refusal.reason, model)) ? refusal : { ...refusal, reason: fallback };
  }
  const { hint, fallback, payment } = candidate;
  if (candidate.incomplete) return { ok: true as const, hint };
  if (await safe(read, hint.text, model)) {
    if (!payment) return { ok: true as const, hint };
    return {
      ok: true as const,
      hint: {
        ...hint,
        ...payment,
        text: `This hint costs ${payment.cost} point${payment.cost === 1 ? "" : "s"}. Take it?`,
      },
    };
  }
  return { ok: true as const, hint: { ...hint, text: fallback } };
}
