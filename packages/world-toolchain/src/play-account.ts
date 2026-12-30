import {
  isPlaced,
  type JournalEventDraft,
  type MobilityPayload,
  ruleChanges,
  sensesOf,
  VISITOR_MOBILITY,
  VISITOR_TRANSITION,
  visitorsOf,
} from "../../application/src/index.js";
import type { CommandId } from "../../contracts/src/index.js";
import {
  type AccountClaim,
  type AccountEvidence,
  type GameDeclaration,
  type WorldState,
  worldEventRole,
} from "../../domain/src/index.js";
import {
  hasFullDetail,
  namedForAccount,
  resolveAnchoredPerception,
  senseSubject,
  visitorBodySenses,
  visitorDark,
  visitorItem,
  visitorItemById,
  type WorldPerceptionPolicy,
} from "../../kernel/src/index.js";
import type { VisitorPolicy } from "../../world-pack-sdk/src/index.js";
import type { Position } from "./play-world.js";

interface Entry {
  answer: string | null;
  citation: string;
  witnesses: string[];
}
export type Accounts = Record<string, (Entry | null)[]>;

function observed(
  claim: AccountClaim,
  event: JournalEventDraft,
  commandId: CommandId,
  state: WorldState,
  policy: VisitorPolicy & Parameters<typeof visitorBodySenses>[0],
  perception?: WorldPerceptionPolicy,
): Entry | undefined {
  const {
    eventId: citation,
    attribution: { personaId },
  } = event;
  const visitors = visitorsOf(state);
  const here = visitors.all().filter(isPlaced);
  if (claim.role) {
    if (event.type !== claim.event) return;
    const fact = ruleChanges([{ ...event, commandId, partitionSequence: 1n }]).kernelEvents[0]
      ?.event;
    if (!fact) return;
    const answer = namedForAccount(state.entities, worldEventRole(fact, claim.role), claim.answer);
    const witnesses = here.flatMap((body) => {
      if (!perception || !answer) return [];
      const seen = resolveAnchoredPerception(
        state,
        { eventId: citation, commandId, kernelEvent: fact },
        perception,
        { observerId: `scene:${body.personaId}`, spaceId: body.spaceId, ceiling: "full" },
        { policy, personaId: body.personaId, senses: sensesOf(visitors, body) },
      );
      return (claim.role === "actor" ? seen?.actorId : seen?.targetId) === answer
        ? [body.personaId]
        : [];
    });
    return { answer, citation, witnesses };
  }
  const arrival = claim.event === "joined" || claim.event === "moved";
  if (event.type !== (arrival ? VISITOR_TRANSITION : VISITOR_MOBILITY)) return;
  const payload = event.payload as Pick<MobilityPayload, "spaceId" | "action"> & { kind: string };
  if (payload.kind !== claim.event) return;
  const answer =
    claim.answer === "person"
      ? (personaId ?? null)
      : claim.answer === "place"
        ? payload.spaceId
        : "objectId" in payload.action
          ? payload.action.objectId
          : null;
  const witnesses = here.flatMap((body) => {
    if (body.spaceId !== payload.spaceId) return [];
    const observer = { personaId: body.personaId, senses: sensesOf(visitors, body) };
    const lit =
      visitorBodySenses(policy).includes("sight") &&
      !visitorDark(policy, body.spaceId, state, observer.senses);
    // Entering a room writes an arrival. A player's own handling is an act, not a notebook entry.
    if (personaId === body.personaId)
      return arrival && (lit || claim.answer === "person") ? [body.personaId] : [];
    if (!lit) return [];
    const anchor = {
      observerId: `scene:${body.personaId}`,
      spaceId: body.spaceId,
      ceiling: "full",
    } as const;
    if (
      perception &&
      !hasFullDetail(
        senseSubject(state, perception, anchor, undefined, citation, "sight"),
        anchor.observerId,
      )
    )
      return [];
    if (!arrival) {
      if (!("objectId" in payload.action)) return [];
      const item = visitorItemById(policy, payload.action.objectId);
      if (!item || visitorItem(policy, observer, item, true)?.id !== payload.action.objectId)
        return [];
    }
    return [body.personaId];
  });
  return { answer, citation, witnesses };
}

// Only the first matching event can support a claim. Copy on write so sibling paths keep their own notebooks.
export function noteAccounts(
  position: Pick<Position, "accounts">,
  policy: VisitorPolicy & Parameters<typeof visitorBodySenses>[0],
  state: WorldState,
  perception: WorldPerceptionPolicy | undefined,
  commandId: CommandId,
  event: JournalEventDraft,
) {
  for (const game of policy.games ?? []) {
    if (!game.question) continue;
    const prior = position.accounts?.[game.id];
    const entries = game.question.map(
      (claim, i) =>
        prior?.[i] ?? observed(claim, event, commandId, state, policy, perception) ?? null,
    );
    if (entries.some((e, i) => e && !prior?.[i]))
      position.accounts = { ...position.accounts, [game.id]: entries };
  }
}

export function accountEvidence(
  position: Position,
  player: number,
  game: GameDeclaration,
): AccountEvidence | undefined {
  const persona = position.seating[player - 1]?.persona;
  if (!game.question || !persona) return;
  const entries = position.accounts?.[game.id] ?? [];
  return {
    head: 0n,
    claims: game.question,
    learned: entries.flatMap((e) => (e?.witnesses.includes(persona) ? [e.citation] : [])),
    record: game.question.map((_, i) => ({
      answer: entries[i]?.answer ?? null,
      causes: entries[i] ? [entries[i].citation] : [],
    })),
  };
}

export function accountAction(
  position: Position,
  player: number,
  game: GameDeclaration,
  incomplete?: (reason: string) => void,
) {
  const persona = position.seating[player - 1]?.persona;
  const open = position.document.state.games?.open.find((g) => g.game === game.id);
  if (
    !persona ||
    !game.question ||
    open?.accountHeld ||
    !open?.players.some((p) => p.personaId === persona && p.status === "playing")
  )
    return;
  const answers = [];
  for (const e of position.accounts?.[game.id] ?? []) {
    if (!e) return;
    // Players confirm the same list. Only accountEvidence supplies each one's learned citations.
    if (
      !e.answer ||
      !open.players.some((p) => p.status === "playing" && e.witnesses.includes(p.personaId))
    ) {
      incomplete?.("unavailable evidence: game-account");
      return;
    }
    answers.push({ answer: e.answer, citation: e.citation });
  }
  if (answers.length !== game.question.length) return;
  return { kind: "game-account" as const, answers };
}
