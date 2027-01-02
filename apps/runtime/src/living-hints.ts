import type { GameHintLevel } from "@clockgrove/domain";
import { type gameHint, sha256Hex } from "@clockgrove/kernel";
import { hintSpoilerDecision } from "@clockgrove/model-gateway";
import { claimHint, type HintClaim, type HintProgress, recordHint } from "@clockgrove/persistence";
import { hintKnowledge, knownNames } from "./hint-knowledge.js";
import { modelPlayers } from "./model-players.js";
import { type FinishCall, runRefereeCall } from "./referee-spend.js";
import type { SightedRead } from "./visitor-looks/family.js";
import type { WordsModel } from "./visitor-referee.js";

type Knowledge = NonNullable<ReturnType<typeof hintKnowledge>>;

function planScreen(read: SightedRead, text: string, knowledge: Knowledge, words?: WordsModel) {
  const { authorization, visitor, sight } = read;
  if (!sight.anchor) return;
  if (!words) return { local: true };
  const { seen, unseen } = knowledge;
  const decision = hintSpoilerDecision({ text, seen, unseen });
  const callId = crypto.randomUUID();
  const call = words.plan({
    action: text,
    callId,
    attribution: {
      tenantId: authorization.tenantId,
      worldId: visitor.worldId,
      principalId: authorization.principalId,
      personaId: visitor.personaId,
      actorId: null,
      audience: { kind: "space", id: sight.anchor },
    },
    state: modelPlayers(read.state.visitors ?? []).mask(decision.state),
    questions: {
      spoiler: {
        ...decision.question,
        instructions:
          decision.question.instructions +
          " Answer yes also for any thing, place or person not accounted for by seen, including aliases, hidden identifiers and uncertain references.",
      },
    },
  });
  if (!call) return;
  if ("code" in call) return { ruling: call.code };
  const send = call.send;
  return {
    async judge(claim: HintClaim) {
      const result = await runRefereeCall(
        read,
        "hint-check",
        callId,
        call,
        words.usageSecret,
        undefined,
        claim,
      );
      if ("ruling" in result)
        return { ruling: result.cause ?? result.ruling, ...(result.claimed && { claim }) };
      return {
        claim: { ...claim, ...(result.finish && { finish: result.finish }) },
        ruling: verdict(result.answer),
      };
    },
  };
  function verdict(answer: Awaited<ReturnType<typeof send>>) {
    if (answer.status !== "completed") {
      if (answer.code === "budget_exceeded" || answer.code === "spend-cap-reached")
        return "referee-budget";
      if (answer.code === "invalid_output" || answer.code === "refused") return "invalid";
      return "failed";
    }
    const reveals = decision.reveals(answer.labels.spoiler ?? "");
    return reveals === undefined ? "uncertain" : reveals ? "spoiler" : "cleared";
  }
}

async function checkWords(
  read: SightedRead,
  text: string,
  model: (() => WordsModel | undefined) | undefined,
  knowledge = hintKnowledge(read),
): Promise<{ ruling: string; claim?: HintClaim & { finish?: FinishCall } }> {
  if (!knowledge) return { ruling: "no-view" };
  const words = model?.();
  const plan = planScreen(read, text, knowledge, words);
  if (!plan) return { ruling: "unavailable" };
  if ("ruling" in plan) return { ruling: plan.ruling };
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
  if ("judge" in plan) return plan.judge(claim);
  const ruling = await claimHint(read, claim);
  if (ruling !== "claimed") return { ruling };
  return { claim, ruling: knownNames(text, knowledge) ? "known" : "unknown-name" };
}

async function screen(
  read: SightedRead,
  text: string,
  model?: () => WordsModel | undefined,
  knowledge?: Knowledge,
) {
  const result = await checkWords(read, text, model, knowledge).catch(() => ({
    ruling: "failed",
    claim: undefined,
  }));
  return { ...result, cleared: result.ruling === "known" || result.ruling === "cleared" };
}

async function saveHint(
  read: SightedRead,
  answer: Parameters<typeof recordHint>[1],
  claim?: HintClaim & { finish?: FinishCall },
) {
  if (claim?.finish) return claim.finish({ kind: "hint", screen: claim.screen, answer });
  return recordHint(read, answer, claim);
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
    const { code, reason } = candidate;
    const { ruling, claim, cleared } =
      "fallback" in candidate
        ? await screen(read, reason, model)
        : { ruling: code, claim: undefined, cleared: true };
    const text = !cleared && "fallback" in candidate ? candidate.fallback : reason;
    await saveHint(read, { level, gameId, text, cost: 0, outcome: "refused", ruling }, claim);
    return { ok: false as const, code, reason: text };
  }
  const { reply, ruling, claim, cost, outcome } = await screenedHint(
    read,
    candidate,
    model,
    preview,
    current?.knowledge,
  );
  await saveHint(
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
  knowledge?: Knowledge,
) {
  const { hint, fallback, payment } = candidate;
  const { ruling, claim, cleared } = candidate.incomplete
    ? { ruling: candidate.reason ?? "incomplete", claim: undefined, cleared: false }
    : await screen(read, hint.text, model, knowledge);
  const quote = cleared && payment;
  const reply =
    preview && cleared && !quote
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
