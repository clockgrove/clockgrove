import {
  type AccountClaim,
  answerSubjects,
  hearSubjects,
  type StancesPolicy,
} from "@clockgrove/domain";

export interface Evidence {
  game: string;
  goals: string[];
  traces: string[];
  rules: Map<string, string[][]>;
}

interface Probe {
  subject: string;
  kind: "question" | "guess";
  words: string;
  replies: {
    actorId: string;
    lines: string[];
    statements: string[];
    lies: string[];
    mistaken: string[];
    settles: number[];
  }[];
  settles: number[];
  complete: boolean;
}

/** Enumerate conjunctions backwards. Replacing one derived term by each of its
 * alternatives preserves every proof. A repeated set adds nothing, even in cycles. */
function supports(goal: string, rules: Evidence["rules"], spend: () => boolean) {
  const queue = [[goal]];
  const seen = new Set([JSON.stringify([goal])]);
  let found: string[][] = [];
  for (const terms of queue) {
    if (!spend()) break;
    const next = terms.find((term) => rules.has(term));
    if (next === undefined) {
      if (!found.some((set) => set.every((id) => terms.includes(id)))) {
        found = found.filter((set) => !terms.every((id) => set.includes(id)));
        found.push(terms);
      }
      continue;
    }
    const rest = terms.filter((term) => term !== next);
    for (const alternative of rules.get(next) ?? []) {
      if (!spend()) return found;
      const expanded = [...new Set([...rest, ...alternative])].sort();
      const key = JSON.stringify(expanded);
      if (!seen.has(key)) {
        seen.add(key);
        queue.push(expanded);
      }
    }
  }
  return found;
}

/** Only the returned words count, including when a guess ends a stance. */
function ask(
  policy: StancesPolicy,
  actorId: string,
  words: string,
  truth: Set<string>,
): Probe["replies"][number] {
  const heard = hearSubjects(policy, actorId, words);
  const speaker = { principalId: "author", personaId: "author" };
  const reply =
    heard &&
    answerSubjects(
      policy,
      undefined,
      { actorId, speaker },
      heard,
      { people: [], games: [], everyone: false },
      "probe",
    );
  const statements = new Set<string>(),
    lies = new Set<string>(),
    mistaken = new Set<string>();
  for (const answer of reply?.answers ?? []) {
    for (const { claimId } of answer.said.claims) {
      if (answer.gave === "lie") lies.add(claimId);
      else if (truth.has(claimId)) statements.add(claimId);
      else mistaken.add(claimId);
    }
  }
  return {
    actorId,
    lines: reply?.answers.map((answer) => answer.said.words) ?? [],
    statements: [...statements],
    lies: [...lies],
    mistaken: [...mistaken],
    settles: [],
  };
}

function* prompts(policy: StancesPolicy) {
  for (const subject of policy.subjects)
    for (const wording of subject.asked)
      yield { subject: subject.id, kind: "question" as const, words: wording + "?" };
  for (const subject of policy.subjects)
    for (const fact of subject.facts)
      for (const claim of fact.claims)
        for (const words of claim.heard)
          yield { subject: subject.id, kind: "guess" as const, words };
}

/** Audit a validated question with a finite budget shared by probes and proof search. */
export function checkKnowledge(
  question: readonly AccountClaim[],
  policy: StancesPolicy,
  evidence: Evidence,
  limit: number,
) {
  const truth = new Set(
    policy.subjects.flatMap((subject) =>
      subject.facts.flatMap((fact) => fact.claims.filter((c) => c.true).map((c) => c.id)),
    ),
  );
  let checked = 0;
  let stoppedAt: string | null = null;
  function spend(stage: string) {
    if (checked === limit) {
      stoppedAt ??= stage;
      return false;
    }
    checked++;
    return true;
  }
  const probes: Probe[] = [];
  const honest = new Set(evidence.traces);
  const lies = new Set<string>();
  const mistakes = new Set<string>();
  outer: for (const prompt of prompts(policy)) {
    const probe: Probe = { ...prompt, replies: [], settles: [], complete: false };
    probes.push(probe);
    for (const { actorId } of policy.characters) {
      if (!spend("replies")) break outer;
      const reply = ask(policy, actorId, prompt.words, truth);
      probe.replies.push(reply);
      for (const id of reply.statements) honest.add(id);
      for (const id of reply.lies) lies.add(id);
      for (const id of reply.mistaken) mistakes.add(id);
    }
    probe.complete = true;
  }
  const claims = question.map((claim, index) => {
    const goal = evidence.goals[index]!;
    const sets = supports(goal, evidence.rules, () => spend("deductions"));
    const available = sets.filter((set) =>
      set.every((id) => honest.has(id) || lies.has(id) || mistakes.has(id)),
    );
    const valid = available.filter((set) => set.every((id) => honest.has(id)));
    const singles: { actorId: string; probe: number }[] = [];
    if (valid.length) {
      for (const [i, probe] of probes.entries()) {
        const group = new Set<string>();
        for (const reply of probe.replies) {
          for (const id of reply.statements) group.add(id);
          if (valid.some((set) => set.every((id) => reply.statements.includes(id)))) {
            reply.settles.push(index);
            singles.push({ actorId: reply.actorId, probe: i });
          }
        }
        if (valid.some((set) => set.every((id) => group.has(id)))) probe.settles.push(index);
      }
    }
    const status = valid.length
      ? "supported"
      : stoppedAt
        ? "unknown"
        : !available.length
          ? "unreachable"
          : available.every((set) => set.some((id) => lies.has(id) && !mistakes.has(id)))
            ? "lie-only"
            : "mistaken";
    return {
      claim,
      goal,
      status,
      singles,
      supports: valid.map((set) => ({
        statements: set.filter((id) => truth.has(id)),
        traces: set.filter((id) => !truth.has(id)),
      })),
    };
  });
  return {
    game: evidence.game,
    scope: "fresh declared questions and guesses",
    limit,
    checked,
    complete: stoppedAt === null,
    stoppedAt,
    claims,
    probes,
  };
}
