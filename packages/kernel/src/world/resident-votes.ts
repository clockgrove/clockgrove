import { DEFAULT_DEED_POLICY, type WorldPersonaId } from "@clockgrove/contracts";
import {
  applyCommonsFact,
  type CommonsFact,
  type CommonsPolicy,
  type CommonsProposal,
  type CommonsVoter,
  findEntity,
  isCharacter,
  ownerOf,
  residentPersona,
  type WorldState,
} from "@clockgrove/domain";
import { type RegardInput, regardFor } from "../cognition/regard.js";
import { DEFAULT_RELATIONSHIP_POLICY } from "../cognition/relationships.js";
import { visitorsOf } from "../visitor/bodies.js";
import { residentSenses } from "../visitor/characters.js";
import { currentOption, empty } from "../visitor/commons-map.js";
import { type CommonsActor, decideCommons } from "../visitor/families.list.js";
import type { VisitorSenses } from "../visitor/knowledge.js";
import type { VisitorMap } from "../visitor/map.js";
import { visible } from "../visitor/owning.js";
import { archetype } from "../visitor/possessions.js";

type Setting = CommonsPolicy["settings"][number];
type Option = Setting["options"][number];
type Ballot = Extract<CommonsFact, { action: "propose" | "vote" }>;
export interface Voting {
  readonly map: VisitorMap;
  readonly visitors: CommonsActor["visitors"];
}

// package-export
export function tellVote(
  state: WorldState,
  map: VisitorMap,
  personaId: string,
  residentId: string,
  proposalId: string,
  optionId: string,
  evidence?: Pick<RegardInput, "beliefs" | "relationships">,
  policy = DEFAULT_RELATIONSHIP_POLICY,
  deeds = DEFAULT_DEED_POLICY,
): Extract<CommonsFact, { action: "tell-vote" }> | undefined {
  const proposal = state.commons?.proposals.find((p) => p.proposalId === proposalId);
  if (
    !proposal ||
    state.simulationTime >= BigInt(proposal.closesAt) ||
    !map.commons?.voters?.some((v) => v.residentId === residentId)
  )
    return;
  const voter = residentPersona(residentId);
  if (
    !proposal.electorate.includes(voter) ||
    proposal.yes.includes(voter) ||
    proposal.no.includes(voter)
  )
    return;
  const setting = map.commons.settings.find((s) => s.id === proposal.settingId);
  if (
    !setting ||
    (optionId !== proposal.optionId && optionId !== currentOption(state.commons ?? empty, setting))
  )
    return;
  const { trust, affection } = regardFor({
    holderId: residentId,
    personId: personaId,
    at: Number(state.simulationTime),
    policy,
    deeds,
    beliefs: evidence?.beliefs ?? [],
    relationships: evidence?.relationships ?? [],
  });
  return {
    action: "tell-vote",
    personaId,
    residentId,
    proposalId,
    optionId,
    weight: trust + affection,
  };
}

function interests(state: WorldState, map: VisitorMap, voter: CommonsVoter) {
  const { residentId, work, weights } = voter;
  const home = map.entities.find((e) => e.id === residentId)?.manner?.home;
  const household = state.lifecycle?.entries.find((e) => e.objectId === residentId)?.householdId;
  const goods = new Set<string>();
  if (
    map.commons?.settings.some((s) =>
      s.options.some((o) => o.effects?.some((e) => e.kind === "goods")),
    )
  ) {
    for (const entity of state.entities) {
      const owner = ownerOf(state, map.ownership, entity.objectId)?.owner;
      if (owner?.kind === "character" && owner.objectId === residentId)
        goods.add(archetype(entity));
    }
  }
  return (option: Option) => {
    let score = 0n;
    const reasons: string[] = [];
    for (const { kind, target, reason, amount } of option.effects ?? []) {
      const matches =
        kind === "goods"
          ? goods.has(target)
          : kind === "work"
            ? work.includes(target)
            : kind === "room"
              ? home === target
              : kind === "resident"
                ? residentId === target
                : household === target;
      if (!matches) continue;
      const impact = BigInt(amount) * BigInt(weights[kind] ?? 1);
      if (impact !== 0n) {
        score += impact;
        reasons.push(reason);
      }
    }
    return { option, score, reasons };
  };
}

function knows(
  state: WorldState,
  map: VisitorMap,
  residentId: string,
  proposal: CommonsProposal,
  burning: VisitorSenses["burning"],
) {
  if (
    proposal.witnesses?.includes(residentId) ||
    proposal.messages?.some((m) => m.residentId === residentId)
  )
    return true;
  const board = map.commons?.postingId;
  const resident = findEntity(state.entities, residentId);
  if (!board || !resident) return false;
  const personaId = residentId as WorldPersonaId;
  return visible(
    map,
    state,
    {
      personaId,
      resident: true,
      spaceId: resident.spaceId,
      senses: residentSenses(state, resident.objectId, personaId, burning),
    },
    board,
  );
}

function preference(
  state: WorldState,
  map: VisitorMap,
  voter: CommonsVoter,
  setting: Setting,
  proposal: CommonsProposal,
  burning: VisitorSenses["burning"],
) {
  if (!knows(state, map, voter.residentId, proposal, burning)) return;
  const score = interests(state, map, voter);
  const current = score(
    setting.options.find((o) => o.id === currentOption(state.commons ?? empty, setting))!,
  );
  const proposed = score(setting.options.find((o) => o.id === proposal.optionId)!);
  let difference = proposed.score - current.score;
  let reason = [...new Set([...proposed.reasons, ...current.reasons])].join(" ");
  if (!difference) {
    for (const m of proposal.messages ?? []) {
      if (m.residentId === voter.residentId)
        difference += BigInt(m.weight) * (m.optionId === proposal.optionId ? 1n : -1n);
    }
    if (!difference) return;
    const wanted = difference > 0n ? proposed : current;
    reason = `People I care about or trust told me they want ${wanted.option.label}.`;
  }
  const choice = difference > 0n ? "yes" : "no";
  return {
    choice,
    words: `${choice} on ${setting.name} — ${proposed.option.label}. ${reason}`,
  } as const;
}

// package-export
export function residentVoteAnswer(
  state: WorldState,
  map: VisitorMap,
  residentId: string,
): string | undefined {
  const voter = map.commons?.voters?.find((v) => v.residentId === residentId);
  if (!voter) return;
  const personaId = residentPersona(residentId);
  const answers: string[] = [];
  const burning = map.commons?.postingId ? visitorsOf(state).burning() : [];
  for (const setting of map.commons?.settings ?? []) {
    const proposal = state.commons?.proposals.find((p) => p.settingId === setting.id);
    const past = state.commons?.answers?.find(
      (a) => a.personaId === personaId && a.settingId === setting.id,
    );
    if (proposal && proposal.proposalId !== past?.proposalId) {
      const intent = preference(state, map, voter, setting, proposal, burning);
      if (intent) answers.push(`I intend to vote ${intent.words}`);
      else if (knows(state, map, residentId, proposal, burning))
        answers.push(`I'm undecided on ${setting.name}.`);
      else if (past) answers.push(past.answer);
    } else if (past) answers.push(past.answer);
  }
  return answers.join(" ") || undefined;
}

export function residentBallots(state: WorldState, { map, visitors }: Voting): Ballot[] {
  const rules = map.commons;
  if (
    !rules?.voters?.length ||
    (!state.commons?.proposals.length && !rules.voters.some((v) => v.proposeAt !== undefined))
  )
    return [];
  const burning = rules.postingId ? visitorsOf(state).burning() : [];
  const residents = rules.voters.flatMap((voter) => {
    const body = findEntity(state.entities, voter.residentId);
    if (!isCharacter(body)) return [];
    const actor: CommonsActor = {
      entities: state.entities,
      personaId: residentPersona(voter.residentId),
      residentId: voter.residentId,
      roles: rules.residentRoles,
      spaceId: body.spaceId,
      now: state.simulationTime,
      ...(visitors && { visitors }),
    };
    return [{ voter, actor }];
  });
  const facts: Ballot[] = [];
  let commons = state.commons ?? empty;
  function cast(fact: Ballot) {
    facts.push(fact);
    commons = applyCommonsFact(commons, fact);
  }
  for (const setting of rules.settings) {
    const open = () => commons.proposals.find((p) => p.settingId === setting.id);
    const until = commons.decided?.find((d) => d.settingId === setting.id)?.until;
    if (!open() && (!until || BigInt(until) <= state.simulationTime)) {
      for (const { voter, actor } of residents) {
        if (voter.proposeAt === undefined) continue;
        const options = setting.options.map(interests(state, map, voter));
        const current = options.find((o) => o.option.id === currentOption(commons, setting))!;
        const best = options.reduce((a, b) => (b.score > a.score ? b : a));
        if (best.score - current.score < BigInt(voter.proposeAt)) continue;
        const decision = decideCommons(map, commons, actor, {
          kind: "propose",
          settingId: setting.id,
          optionId: best.option.id,
        });
        if (decision.ok && decision.fact.action === "propose") {
          const witnesses = residents
            .filter((r) => r.actor.spaceId === actor.spaceId)
            .map((r) => r.voter.residentId)
            .sort();
          const reasons = [...new Set([...best.reasons, ...current.reasons])].join(" ");
          cast({
            ...decision.fact,
            witnesses,
            answer: `I proposed and voted yes on ${setting.name} — ${best.option.label}. ${reasons}`,
          });
          break;
        }
      }
    }
    for (const { voter, actor } of residents) {
      const proposal = open();
      if (!proposal) break;
      if (proposal.yes.includes(actor.personaId) || proposal.no.includes(actor.personaId)) continue;
      const vote = preference({ ...state, commons }, map, voter, setting, proposal, burning);
      if (!vote) continue;
      const decision = decideCommons(map, commons, actor, {
        kind: "vote",
        proposalId: proposal.proposalId,
        choice: vote.choice,
      });
      if (decision.ok && decision.fact.action === "vote")
        cast({ ...decision.fact, answer: `I voted ${vote.words}` });
    }
  }
  return facts;
}
