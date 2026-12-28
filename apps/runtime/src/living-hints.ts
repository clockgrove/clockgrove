import type { GameHintLevel } from "@clockgrove/domain";
import { type gameHint, sha256Hex } from "@clockgrove/kernel";
import { hintSpoilerDecision } from "@clockgrove/model-gateway";
import { claimHint, type HintClaim, type HintProgress, recordHint } from "@clockgrove/persistence";
import { hintKnowledge, knownNames } from "./hint-knowledge.js";
import type { SightedRead } from "./visitor-looks/family.js";
import type { WordsModel } from "./visitor-referee.js";

type Knowledge = NonNullable<ReturnType<typeof hintKnowledge>>;

function planScreen(read: SightedRead, text: string, knowledge: Knowledge, words?: WordsModel) {
  const { authorization, visitor, sight } = read;
  if (!sight.anchor) return;
  if (!words)
    return {
      charge: undefined,
      judge: async () => (knownNames(text, knowledge) ? "known" : "unknown-name"),
    };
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
  if (!call || "code" in call) return;
  return {
    charge: Math.max(1, Math.ceil(call.ceilingMicrousd)),
    async judge() {
      const answer = await call.send();
      if (answer.status !== "completed") return "failed";
      const reveals = decision.reveals(answer.labels.spoiler ?? "");
      return reveals === undefined ? "uncertain" : reveals ? "spoiler" : "cleared";
    },
  };
}

async function screen(
  read: SightedRead,
  text: string,
  model: (() => WordsModel | undefined) | undefined,
  knowledge: Knowledge | undefined,
): Promise<{ ruling: string; claim?: HintClaim }> {
  if (!knowledge) return { ruling: "no-view" };
  const words = model?.();
  const plan = planScreen(read, text, knowledge, words);
  if (!plan) return { ruling: "unavailable" };
  // Set iteration order can change on replay. Only the name screen consumes identifiers.
  const { seen, unseen, ids, handles, names } = knowledge;
  const inputs = [
    text,
    seen.toSorted(),
    unseen.toSorted(),
    ...(words ? [] : [[...ids].sort(), [...handles].sort(), [...names].sort()]),
  ];
  const screen = sha256Hex(new TextEncoder().encode(JSON.stringify(inputs)));
  const claim = { screen, ticket: crypto.randomUUID() };
  const ruling = await claimHint(read, claim, plan.charge);
  if (ruling !== "claimed") return { ruling };
  return { claim, ruling: await plan.judge().catch(() => "failed") };
}

/** Store only the words returned, never a withheld candidate. */
export async function recordedHint(
  read: SightedRead,
  candidate: ReturnType<typeof gameHint>,
  level: GameHintLevel,
  gameId?: string,
  model?: () => WordsModel | undefined,
  current?: { progress: HintProgress; knowledge: Knowledge | undefined },
  preview = false,
) {
  if (!candidate.ok) {
    await recordHint(read, {
      level,
      gameId,
      text: candidate.reason,
      cost: 0,
      outcome: "refused",
      ruling: candidate.code,
    });
    return candidate;
  }
  const { reply, ruling, claim, cost, outcome } = await screenedHint(
    read,
    candidate,
    model,
    preview,
    current?.knowledge,
  );
  await recordHint(
    read,
    {
      gameId: reply.gameId,
      level,
      text: reply.text,
      cost,
      outcome,
      ruling,
      ...(outcome === "given" && current && { progress: current.progress }),
    },
    claim,
  );
  return { ok: true as const, hint: reply };
}

export async function screenedHint(
  read: SightedRead,
  candidate: Extract<ReturnType<typeof gameHint>, { ok: true }>,
  model?: () => WordsModel | undefined,
  preview = false,
  knowledge = hintKnowledge(read),
) {
  const { hint, fallback, payment } = candidate;
  const { ruling, claim } = candidate.incomplete
    ? { ruling: candidate.reason ?? "incomplete", claim: undefined }
    : await screen(read, hint.text, model, knowledge).catch(() => ({
        ruling: "failed",
        claim: undefined,
      }));
  const cleared = ruling === "known" || ruling === "cleared";
  const quote = cleared && payment;
  const reply =
    preview && !quote
      ? { ...hint, cost: 0, text: "This hint is free." }
      : quote
        ? {
            ...hint,
            ...quote,
            text: `This hint costs ${quote.cost} point${quote.cost === 1 ? "" : "s"}. Take it?`,
          }
        : cleared
          ? hint
          : { ...hint, text: fallback };
  return {
    reply,
    ruling,
    claim,
    cost: quote ? quote.cost : cleared && !preview ? (candidate.charged ?? 0) : 0,
    outcome: !cleared ? "withheld" : quote || preview ? "quoted" : "given",
  } as const;
}
