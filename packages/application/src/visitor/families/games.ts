import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { applyGameFact, type GameFact, gameFactOf } from "@clockgrove/domain";
import {
  decideGame,
  type GameAction,
  perceiveVisitorSpeech,
  witnessedSpeech,
} from "@clockgrove/kernel";
import { VISITOR_COMMONS } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { decodeAction, holdsOnly, isRecord, joined } from "../reading.js";
import { atRecordedTime } from "../recorded.js";

declare module "../family.js" {
  interface VisitorFamilies {
    games: { readonly commons: GameAction };
  }
}

const GAME_ACTION_FIELDS: Readonly<Record<GameAction["kind"], readonly string[]>> = {
  "game-start": ["game"],
  "game-invite": ["gameId", "personaId"],
  "game-join": ["gameId"],
  "game-give-up": ["gameId"],
  "game-agree": ["gameId"],
};

/** The ending a recorded `visitor.commons` event is, if it is one. */
export function gameEndingOf(
  payload: unknown,
): Extract<GameFact, { readonly action: "game-ended" }> | undefined {
  const fact = isRecord(payload) ? gameFactOf(payload.fact) : undefined;
  return fact?.action === "game-ended" ? fact : undefined;
}

export const gamesFamily: VisitorFamily<"games"> = {
  id: "games",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  decode({ payload }) {
    if (!holdsOnly(payload, "action")) return undefined;
    const commons = decodeAction<GameAction>(
      GAME_ACTION_FIELDS,
      payload.action,
      (_field, value) => typeof value === "string",
    );
    return commons && joined({ commons });
  },
  reads: () => ({}),
  run(act, { commons }) {
    const { policy, state, personaId } = act;
    const decision = decideGame(
      policy.games,
      state.games,
      {
        personaId,
        roles: act.request.authorityDecision.inputs.roles.map(String),
        visitors: act.locked.visitorListeners ?? [],
      },
      commons,
    );
    return recordFact(
      act,
      decision.ok
        ? {
            ...decision,
            state: {
              ...state,
              games: applyGameFact(state.games, decision.fact, state.simulationTime),
            },
          }
        : decision,
    );
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, gameFactOf, (at, fact) => ({
        ...at,
        games: applyGameFact(at.games, fact, at.simulationTime),
      })),
  },
  /** An ending is perceived as words said aloud where it happened are; nothing else of a game is. */
  recover(event) {
    const ending = gameEndingOf(event.payload);
    if (!ending) return undefined;
    const { eventId, commandId } = event;
    return atRecordedTime(event, (state, policy, options) =>
      ending.spaces.flatMap((space) => {
        const spaceId = space as SpaceId;
        const { witnesses } = witnessedSpeech(
          { kind: "say", text: ending.says },
          spaceId,
          state,
          ending.gameId as WorldPersonaId,
          policy,
        );
        return perceiveVisitorSpeech(
          state,
          {
            type: VISITOR_COMMONS,
            eventId,
            commandId,
            spaceId,
            observers: witnesses.map((observerId) => ({
              observerId,
              modality: "sound",
              reasonCode: "space-contents",
            })),
          },
          policy,
          options,
        );
      }),
    );
  },
};
