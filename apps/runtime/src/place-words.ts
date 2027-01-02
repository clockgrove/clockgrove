import {
  type JournalExecuteResult,
  type LockedPartitionState,
  type RefereeAnswer,
  RefereePrepared,
  type VisitorSurroundings,
  type WorldCommandJournal,
} from "@clockgrove/application";
import {
  decodeCanonicalNode,
  encodeCanonicalNode,
  type VoiceMode,
  type WorldModeState,
} from "@clockgrove/contracts";
import { guestLabel } from "@clockgrove/domain";
import { screenedByCover } from "@clockgrove/kernel";
import {
  type PendingAsk,
  type PostgreSqlClient,
  type PostgreSqlPlaceJournal,
  pendingAsk,
  saveAsk,
} from "@clockgrove/persistence";
import { playChecks } from "./play-caller.js";
import { recognisesVisitorsAt } from "./scene-perceptions.js";
import type { Look } from "./visitor-looks/family.js";
import { dispatchVisitorReferee, type refereeModel } from "./visitor-referee.js";

class RepeatedAsk {
  constructor(readonly stored: unknown) {}
}

type Decision = NonNullable<LockedPartitionState["refereeDecision"]>;

/** Only the choice is provisional. A physical ruling still goes through the locked journal. */
export function placeWords(
  client: PostgreSqlClient,
  place: PostgreSqlPlaceJournal,
  act: Parameters<PostgreSqlPlaceJournal["forAct"]>[0],
  policyVersion: bigint | undefined,
  visitor: Look["visitor"],
  model: ReturnType<typeof refereeModel>,
  words: { around: VisitorSurroundings; original?: string | null | undefined },
  resources: Look["resources"],
  introductions: readonly string[] | undefined,
  saveWithAct: (ask: PendingAsk, mode?: WorldModeState, voice?: VoiceMode) => void,
  resume?: import("@clockgrove/persistence").PendingWords,
  history?: import("@clockgrove/persistence").WordHistory,
): WorldCommandJournal {
  const journal = place.forAct(act, policyVersion);
  return {
    ...journal,
    async executeWorldCommand(request, step, ...rest) {
      if (resume && !resume.answer) return journal.executeWorldCommand(request, step, ...rest);
      const { confirmCommandId } = request.command.payload as { confirmCommandId?: string };
      const prior = history?.warning ?? resume;
      const savedDecision = prior?.commandId === confirmCommandId ? prior : undefined;
      let decision: Decision | undefined = savedDecision?.answer
        ? {
            prepared: decodeCanonicalNode(savedDecision.prepared) as Decision["prepared"],
            answer: savedDecision.answer,
          }
        : undefined;
      let settledMode: WorldModeState | undefined;
      let askedAt: bigint | undefined;
      const known = new Set(introductions);
      for (;;) {
        const result = await place.readWords(request, act, (locked, players, claim, head) => {
          words.around = {
            ...words.around,
            peopleAt(state, here, lit) {
              const beside = (locked.players ?? []).filter(
                (body) =>
                  body.spaceId === here &&
                  body.personaId !== visitor.personaId &&
                  !screenedByCover(state, here, body.coverId),
              );
              if (!beside.length) return [];
              if (lit && !recognisesVisitorsAt(state, resources, here, visitor.personaId, "sight"))
                return [];
              // Introductions belong to the visit. Presence and cover can change during inference.
              return beside.flatMap((body) =>
                lit || known.has(body.personaId)
                  ? [
                      {
                        id: body.personaId,
                        name: body.playerName ?? guestLabel(body.personaId) ?? "A visitor",
                      },
                    ]
                  : [],
              );
            },
          };
          try {
            const append = step({
              ...locked,
              ...(savedDecision?.hash && { warningActHash: savedDecision.hash }),
              ...(decision && { refereeDecision: { ...decision, unchanged: askedAt === head } }),
            });
            // Only a hint for overlapping the actor load. The speech step checks the listener again.
            const chosen = (append.stableResult as { chosen?: { resident?: { id: string } } })
              ?.chosen;
            const voice =
              chosen?.resident && locked.live?.thing(chosen.resident.id)?.conversationMode;
            return { append, chosen, voice };
          } catch (error) {
            if (!(error instanceof RefereePrepared) || decision) throw error;
            return { error, players, claim, head };
          }
        });
        if (result.append) {
          const { append, chosen, voice } = result;
          // Resident replies can save the ask outside the ordinary chosen-act batch.
          if (!chosen || chosen.resident) await playChecks()?.settlement?.finish();
          if (append.outcome === "committed" && !chosen)
            return journal.executeWorldCommand(request, step, ...rest);
          const ask = pendingAsk(
            request,
            { ...append, events: [], dispatches: [] },
            decision?.answer,
          );
          if (chosen) saveWithAct(ask, settledMode, voice);
          else await saveAsk(client, ask);
          return {
            receiptVersion: 2,
            value: append.stableResult,
            events: [],
            projectionDelta: append.projectionDelta,
            ...(append.outcome === "rejected" && { outcome: "rejected" as const }),
          };
        }
        const { error, players, claim, head } = result;
        const { anchor } = error;
        const prepared = { ...error.prepared, partitionId: visitor.partitionId };
        askedAt = head;
        act.stepped?.(0);
        try {
          const answer = await dispatchVisitorReferee(
            client,
            request.authorization,
            { ...visitor, anchor },
            words.original
              ? { ...prepared, request: { ...prepared.request, original: words.original } }
              : prepared,
            model,
            undefined,
            {
              commandId: request.command.commandId,
              commandBytes: request.commandBytes,
              recorded() {},
              settledMode(mode) {
                settledMode = mode;
              },
              claim: {
                request: claim,
                dispatch: {
                  principalId: request.authorization.principalId,
                  authorityDecisionId: request.authorityDecision.authorityDecisionId,
                  route: request.route,
                  prepared: encodeCanonicalNode(error.recorded),
                },
                replay(stored) {
                  throw new RepeatedAsk(stored);
                },
              },
            },
            players,
            history,
          );
          decision = { prepared: error.recorded, answer };
        } catch (error) {
          if (!(error instanceof RepeatedAsk)) throw error;
          const saved = error.stored as {
            status: string;
            result: JournalExecuteResult;
            prepared: unknown;
            answer: RefereeAnswer | null;
          };
          if (saved.status !== "pending") return saved.result;
          if (!saved.answer) return journal.executeWorldCommand(request, step, ...rest);
          askedAt = undefined;
          decision = {
            prepared: decodeCanonicalNode(saved.prepared) as Decision["prepared"],
            answer: saved.answer,
          };
        }
      }
    },
  };
}
