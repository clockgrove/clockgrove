import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  applyGameFact,
  type GameFact,
  gameActFields,
  gameActs,
  gameFactOf,
  personOf,
  samePerson,
} from "@clockgrove/domain";
import {
  decideGame,
  type GameAction,
  perceiveVisitorSpeech,
  visitorsOf,
  witnessedSpeech,
} from "@clockgrove/kernel";
import type { VisitorAct } from "../act.js";
import { VISITOR_COMMONS } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { offer } from "../offers.js";
import { decodeAction, holdsOnly, isRecord, joined } from "../reading.js";
import { atRecordedTime } from "../recorded.js";

declare module "../family.js" {
  interface VisitorFamilies {
    games: { readonly commons: GameAction };
  }
}

const GAME_ACTION_FIELDS: Readonly<Record<GameAction["kind"], readonly string[]>> = {
  ...gameActFields,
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

/** The visitor as the rules of the world's games read them. */
const playerOf = (act: VisitorAct) => ({
  ...personOf(act),
  roles: act.request.authorityDecision.inputs.roles.map(String),
  visitors: act.locked.visitorListeners ?? [],
});

export const gamesFamily: VisitorFamily<"games"> = {
  id: "games",
  commands: [VISITOR_COMMONS],
  events: [VISITOR_COMMONS],
  decode({ payload }) {
    if (!holdsOnly(payload, "action")) return undefined;
    const kind = isRecord(payload.action) ? payload.action.kind : undefined;
    const schema = gameActs.find((act) => act.kind === kind)?.schema;
    const commons = decodeAction<GameAction>(
      isRecord(payload.action) && "sideId" in payload.action
        ? {
            ...GAME_ACTION_FIELDS,
            "game-start": ["game", "sideId"],
            "game-invite": ["gameId", "personaId", "sideId"],
          }
        : GAME_ACTION_FIELDS,
      payload.action,
      (_field, value) => schema !== undefined || typeof value === "string",
    );
    if (!commons || (schema && !schema.safeParse(payload.action).success)) return undefined;
    return joined({ commons });
  },
  offers({ act, policy: { games: declared = [] }, state, people, personaId }) {
    const player = playerOf(act);
    const open = (action: Exclude<GameAction, { kind: "game-account" }>, says: string) =>
      decideGame(declared, state.games, player, action).ok
        ? [offer({ ...action }, says, VISITOR_COMMONS, { action })]
        : [];
    return [
      ...declared.flatMap(({ id, name }) =>
        open({ kind: "game-start", game: id }, `start a game of ${name}`),
      ),
      ...(state.games?.open ?? []).flatMap(({ gameId, game, players }) => {
        const name = declared.find(({ id }) => id === game)?.name ?? game;
        // Two games of one name are told apart by who else is in them.
        const others = people.filter(({ id }) => id !== personaId);
        const known = others.flatMap((person) =>
          players.some((one) => one.personaId === person.id) ? [person.name] : [],
        );
        const told = known.length ? `${name} with ${known.join(" and ")}` : name;
        return [
          ...open({ kind: "game-join", gameId }, `join the game of ${told}`),
          ...open({ kind: "game-give-up", gameId }, `give up the game of ${told}`),
          ...open({ kind: "game-agree", gameId }, `agree to stop the game of ${told}`),
          ...others.flatMap((person) =>
            open(
              { kind: "game-invite", gameId, personaId: person.id },
              `invite ${person.name} to the game of ${told}`,
            ),
          ),
        ];
      }),
    ];
  },
  reads: () => ({}),
  run(act, { commons }) {
    const { policy, state } = act;
    // A scoped place may omit co-players, and the active roster excludes the dead.
    const visitors = act.locked.live?.visitors ?? visitorsOf(state);
    const account =
      commons.kind === "game-account"
        ? state.games?.open.find((game) => game.gameId === commons.gameId)
        : undefined;
    const decision = decideGame(
      policy.games,
      state.games,
      playerOf(act),
      commons,
      act.accountEvidence?.head === act.locked.coveredHeadSequence
        ? {
            ...act.accountEvidence,
            // Whoever acts is back in play by it. The dead have no say either.
            away: [
              ...(act.locked.players ?? []).filter(({ steppedOut }) => steppedOut),
              ...(account?.players ?? []).filter((player) =>
                visitors
                  .using(player.personaId)
                  .some((body) => body.needs?.diedBy && samePerson(body, player)),
              ),
            ].filter((one) => !samePerson(one, act)),
          }
        : undefined,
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
