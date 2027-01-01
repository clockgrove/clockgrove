import {
  type JournalExecuteResult,
  type LockedPartitionState,
  type RefereeAnswer,
  RefereePrepared,
  type VisitorSurroundings,
  type WorldCommandJournal,
} from "@clockgrove/application";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { guestLabel } from "@clockgrove/domain";
import { screenedByCover } from "@clockgrove/kernel";
import {
  type PendingAsk,
  type PostgreSqlClient,
  type PostgreSqlPlaceJournal,
  pendingAsk,
  saveAsk,
} from "@clockgrove/persistence";
import type { Visit } from "./referee-spend.js";
import { recognisesVisitorsAt } from "./scene-perceptions.js";
import { dispatchVisitorReferee, type refereeModel } from "./visitor-referee.js";

class RepeatedAsk {
  constructor(readonly stored: unknown) {}
}

type Decision = NonNullable<LockedPartitionState["refereeDecision"]>;

/** Only the choice is provisional. A physical ruling still goes through the locked journal. */
export function placeWords(
  client: PostgreSqlClient,
  place: PostgreSqlPlaceJournal,
  fence: { routingEpoch: bigint; authorityEpoch: bigint },
  visitor: Visit["visitor"],
  model: ReturnType<typeof refereeModel>,
  words: { around: VisitorSurroundings },
  resources: Parameters<typeof recognisesVisitorsAt>[1],
  stepped: (() => void) | undefined,
  saveWithAct: (ask: PendingAsk) => void,
  resume?: import("@clockgrove/persistence").PendingWords,
): WorldCommandJournal {
  const journal = place.forAct({ fence });
  return {
    ...journal,
    async executeWorldCommand(request, step, ...rest) {
      if (resume && !resume.answer) return journal.executeWorldCommand(request, step, ...rest);
      let decision: Decision | undefined = resume?.answer
        ? {
            prepared: decodeCanonicalNode(resume.prepared) as Decision["prepared"],
            answer: resume.answer,
          }
        : undefined;
      let askedAt: bigint | undefined;
      for (;;) {
        const result = await place.readWords(request, { fence }, (locked, players, claim, head) => {
          words.around = {
            ...words.around,
            peopleAt: (state, here) =>
              recognisesVisitorsAt(state, resources, here, visitor.personaId, "sight")
                ? (locked.players ?? []).flatMap((body) =>
                    body.spaceId === here &&
                    body.personaId !== visitor.personaId &&
                    !screenedByCover(state, here, body.coverId)
                      ? [
                          {
                            id: body.personaId,
                            name: body.playerName ?? guestLabel(body.personaId) ?? "A visitor",
                          },
                        ]
                      : [],
                  )
                : [],
          };
          try {
            return {
              append: step({
                ...locked,
                ...(decision && { refereeDecision: { ...decision, unchanged: askedAt === head } }),
              }),
            };
          } catch (error) {
            if (!(error instanceof RefereePrepared) || decision) throw error;
            return { error, players, claim, head };
          }
        });
        if (result.append) {
          const { append } = result;
          const chosen = (append.stableResult as { chosen?: unknown })?.chosen;
          if (append.outcome === "committed" && !chosen)
            return journal.executeWorldCommand(request, step, ...rest);
          const ask = pendingAsk(
            request,
            { ...append, events: [], dispatches: [] },
            decision?.answer,
          );
          if (chosen) saveWithAct(ask);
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
        stepped?.();
        try {
          const answer = await dispatchVisitorReferee(
            client,
            request.authorization,
            { ...visitor, anchor },
            prepared,
            model,
            undefined,
            {
              commandId: request.command.commandId,
              commandBytes: request.commandBytes,
              recorded() {},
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
