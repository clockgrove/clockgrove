import { type gameHint, lookAsVisitor } from "@clockgrove/kernel";
import { hintSpoilerDecision } from "@clockgrove/model-gateway";
import { reserveRefereeModelCall } from "@clockgrove/persistence";
import { livingLook } from "./visitor-look.js";
import type { SightedRead } from "./visitor-looks/family.js";
import type { WordsModel } from "./visitor-referee.js";

function question({ sight, state, visitor }: SightedRead, text: string) {
  const { policy, observer, anchor, possessions } = sight;
  const view = lookAsVisitor(policy, anchor, state, possessions, observer);
  if (!view.ok) return;
  const seen = new Set([view.name, ...view.entities.map((item) => item.name)]);
  for (const item of livingLook({ state, sight, view }).carried) seen.add(item.name);
  for (const exit of view.exits) {
    seen.add(exit.name);
    if (exit.destination !== undefined) seen.add(exit.destination);
  }
  // A pack entry alone says nothing about who has found it.
  const found = new Set<string>(
    observer.senses.discoveries
      .filter((d) => d.personaId === visitor.personaId)
      .map((d) => d.objectId),
  );
  for (const item of policy.entities) if (found.has(item.id)) seen.add(item.name);
  const names = new Set([
    ...policy.entities.flatMap((item) => (item.group ? [item.name, item.group] : [item.name])),
    ...policy.spaces.flatMap((room) => [room.name, ...room.exits.map((exit) => exit.name)]),
  ]);
  return hintSpoilerDecision({
    text,
    seen: [...seen],
    unseen: [...names].filter((name) => !seen.has(name)),
  });
}

async function safe(read: SightedRead, text: string, words: WordsModel) {
  const { client, authorization, visitor, sight } = read;
  const decision = question(read, text);
  if (!decision || !sight.anchor) return false;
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

/** Keep both the candidate and the judgement inside the visitor read. */
export async function screenedHint(
  read: SightedRead,
  candidate: ReturnType<typeof gameHint>,
  model?: () => WordsModel | undefined,
) {
  if (!candidate.ok) return candidate;
  const { hint, fallback, payment } = candidate;
  if (candidate.incomplete) return { ok: true as const, hint };
  try {
    const words = model?.();
    if (words && (await safe(read, hint.text, words))) {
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
  } catch {
    // Configuration, reservation and provider failures all withhold the candidate.
  }
  return { ok: true as const, hint: { ...hint, text: fallback } };
}
