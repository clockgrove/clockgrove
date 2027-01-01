import type { SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import {
  type AssignedStart,
  applyGameFact,
  DomainValidationError,
  findEntity,
  type GameFact,
  type GamePerson,
  gameActFields,
  gameActs,
  gameFactOf,
  gamePhase,
  type HarmChange,
  personOf,
  replayHarm,
  type SealedFact,
  samePerson,
  sealedOrders,
} from "@clockgrove/domain";
import {
  availableStarts,
  decideGame,
  type GameAction,
  gameChoices,
  isAsh,
  observedMove,
  perceiveVisitorSpeech,
  placePlayer,
  restoreNamedRandomState,
  serializeNamedRandomState,
  shuffleNamedRandomStream,
  usableResource,
  visitorsOf,
  witnessedSpeech,
} from "@clockgrove/kernel";
import type { VisitorAct } from "../act.js";
import { commonsResults } from "../commons-results.js";
import { VISITOR_COMMONS } from "../events.js";
import { recordFact, replayFact } from "../facts.js";
import type { VisitorFamily } from "../family.js";
import { frameOf } from "../mobility.js";
import { offer, offersFrom } from "../offers.js";
import { decodeAction, holdsOnly, isRecord, joined } from "../reading.js";
import { atRecordedTime } from "../recorded.js";
import { rememberPlacement } from "../transitions.js";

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

function gameText(fact: GameFact, name: string, sealed?: SealedFact) {
  switch (fact.action) {
    case "game-start":
    case "game-pass":
    case "game-join":
    case "game-agree":
    case "game-give-up":
    case "game-account":
      return commonsResults[fact.action](name);
    case "game-invite":
      return commonsResults["game-invite"](name, fact.invited.length);
    case "game-points":
      return commonsResults["game-hint"](name, -fact.worth);
    case "game-orders":
      if (!fact.given) return commonsResults["game-withdraw"](name, fact.round);
      return sealed?.action === "sealed-orders" && sealed.given.orders
        ? commonsResults["game-orders"](name, fact.round, sealed.given.orders.length)
        : commonsResults["game-choose"](name, fact.round);
    default:
      throw new Error("Unexpected player game fact");
  }
}

/** What a player gave for a sealed round, as the world alone keeps it. */
function sealing(by: GamePerson, action: GameAction): SealedFact | undefined {
  const given =
    action.kind === "game-orders"
      ? { orders: sealedOrders(action.orders) }
      : action.kind === "game-choose"
        ? { choice: action.option }
        : undefined;
  if (!given || !("round" in action)) return undefined;
  const { gameId, round } = action;
  return { action: "sealed-orders", gameId, round, given: { ...personOf(by), ...given } };
}

/** The ending a recorded `visitor.commons` event is, if it is one. */
export function gameEndingOf(
  payload: unknown,
): Extract<GameFact, { readonly action: "game-ended" }> | undefined {
  const fact = isRecord(payload) ? gameFactOf(payload.fact) : undefined;
  return fact?.action === "game-ended" ? fact : undefined;
}

/** What a recorded `visitor.commons` event tells the players of a sealed round, if it is one's. */
export function roundNewsOf(payload: unknown):
  | Extract<GameFact, { readonly action: "game-closed" }>
  | (Extract<GameFact, { readonly action: "game-turn" }> & {
      readonly news: "opened" | "reminder";
    })
  | undefined {
  const fact = isRecord(payload) ? gameFactOf(payload.fact) : undefined;
  if (fact?.action === "game-closed") return fact;
  return fact?.action === "game-turn" && fact.news ? { ...fact, news: fact.news } : undefined;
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
    const side = isRecord(payload.action) && "sideId" in payload.action ? ["sideId"] : [];
    const start = isRecord(payload.action) && "startId" in payload.action ? ["startId"] : [];
    const kind = isRecord(payload.action) ? payload.action.kind : undefined;
    const schema = gameActs.find((act) => act.kind === kind)?.schema;
    const commons = decodeAction<GameAction>(
      {
        ...GAME_ACTION_FIELDS,
        "game-start": ["game", ...side, ...start],
        "game-invite": ["gameId", "personaId", ...side],
        "game-join": ["gameId", ...start],
      },
      payload.action,
      (_field, value) => schema !== undefined || typeof value === "string",
    );
    if (!commons || (schema && !schema.safeParse(payload.action).success)) return undefined;
    return joined({ commons });
  },
  offers: offersFrom(({ act, policy: { games: declared = [] }, state, people, personaId }) => {
    const player = playerOf(act);
    const open = (
      action: Exclude<GameAction, { kind: "game-account" | "game-orders" }>,
      says: string,
      ending?: string,
    ) =>
      decideGame(declared, state.games, player, action).ok
        ? [
            {
              ...offer({ ...action }, says, VISITOR_COMMONS, { action }),
              ...(ending && { ending }),
            },
          ]
        : [];
    const enter = (
      action: Extract<GameAction, { kind: "game-start" | "game-join" }>,
      says: string,
      ids?: readonly string[],
    ) =>
      ids
        ? ids.flatMap((startId) => open({ ...action, startId }, `${says} as ${startId}`))
        : open(action, says);
    return [
      ...declared.flatMap((game) =>
        enter(
          { kind: "game-start", game: game.id },
          `start a game of ${game.name}`,
          gameChoices(game).startIds,
        ),
      ),
      ...(state.games?.open ?? []).flatMap((current) => {
        const { gameId, game, players } = current;
        const declaration = declared.find(({ id }) => id === game);
        if (!declaration) return [];
        const name = declaration.name;
        const round = current.turn?.round;
        const phase = gamePhase(declaration, current);
        // Two games of one name are told apart by who else is in them.
        const others = people.filter(({ id }) => id !== personaId);
        const known = others.flatMap((person) =>
          players.some((one) => one.personaId === person.id) ? [person.name] : [],
        );
        const told = known.length ? `${name} with ${known.join(" and ")}` : name;
        return [
          ...enter(
            { kind: "game-join", gameId },
            `join the game of ${told}`,
            gameChoices(declaration, current).startIds,
          ),
          ...open({ kind: "game-pass", gameId }, `pass your turn in ${told}`),
          ...(round && phase?.rule === "sealed"
            ? [
                ...(phase.choose && phase.choose.by !== "bid" ? phase.choose.options : []).flatMap(
                  (option) =>
                    open(
                      { kind: "game-choose", gameId, round, option: option.id },
                      `choose ${option.name} in secret in ${told}`,
                    ),
                ),
                ...open(
                  { kind: "game-withdraw", gameId, round },
                  `take back what you gave in secret in ${told}`,
                ),
              ]
            : []),
          ...open(
            { kind: "game-give-up", gameId },
            `give up the game of ${told}`,
            `Give up the game of ${told}?`,
          ),
          ...open(
            { kind: "game-agree", gameId },
            `agree to stop the game of ${told}`,
            `Agree to stop the game of ${told}?`,
          ),
          ...others.flatMap((person) =>
            open(
              { kind: "game-invite", gameId, personaId: person.id },
              `invite ${person.name} to the game of ${told}`,
            ),
          ),
        ];
      }),
    ];
  }),
  reads({ payload }, { policy }) {
    // Admission may relocate a player's inventory and whole stocks from other rooms.
    const kind = isRecord(payload.action) && payload.action.kind;
    return (kind === "game-start" || kind === "game-join") &&
      policy.games?.some((game) => game.starts)
      ? undefined
      : {};
  },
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
      commons.kind === "game-hint"
        ? { policy, current: act.current, observer: act, anchor: act.spaceId }
        : undefined,
    );
    if (!decision.ok) return recordFact(act, decision);
    const fact =
      decision.fact.action === "game-points" && decision.fact.hint
        ? {
            ...decision.fact,
            credit: {
              at: state.simulationTime.toString(),
              act: commons.kind,
              commandId: act.commandId,
              says: decision.says ?? "Hint",
            },
          }
        : decision.fact;
    const games = applyGameFact(state.games, fact, state.simulationTime);
    const accepted = { ...decision, fact, state: { ...state, games } };
    const current = state.games?.open.find((one) => one.gameId === fact.gameId);
    const game = policy.games?.find(
      (one) => one.id === (fact.action === "game-start" ? fact.game : current?.game),
    );
    const name = game?.name ?? "the game";
    const holdingRecord = sealing(act, commons);
    const receipt = { actText: gameText(fact, name, holdingRecord) };
    if (fact.action === "game-points" && fact.credit)
      return recordFact(act, accepted, {
        receipt: {
          ...receipt,
          scoreChanges: [{ gameId: fact.gameId, ...fact.credit, worth: fact.worth }],
        },
      });
    if (commons.kind !== "game-start" && commons.kind !== "game-join") {
      return recordFact(act, accepted, {
        receipt,
        ...(holdingRecord && { holding: holdingRecord }),
      });
    }
    if (!game?.starts) return recordFact(act, accepted, { receipt });
    const { allocation } = game.starts;
    const pool = availableStarts(game, current);
    const shuffled =
      allocation.by === "seeded" && current?.since === undefined
        ? shuffleNamedRandomStream(
            restoreNamedRandomState(act.locked.document.randomState),
            allocation.stream,
            pool,
            act.locked.exploreOutcome,
          )
        : undefined;
    const seat =
      commons.startId === undefined
        ? (shuffled?.order ?? pool)[0]!
        : pool.find((one) => one.id === commons.startId)!;
    const { invitedBody, roleBodies } = game.starts;
    const body =
      seat.body ??
      (commons.kind === "game-join" ? invitedBody : undefined) ??
      roleBodies?.find(({ role }) => playerOf(act).roles.includes(role))?.body ??
      policy.bodies?.[0]?.id;
    const start = body ? { ...seat, body } : seat;
    const holding: AssignedStart = {
      action: "assigned-start",
      gameId: fact.gameId,
      by: personOf(act),
      start,
    };
    const placement = {
      spaceId: start.place ?? act.spaceId,
      items: [...(start.held ?? []), ...(start.amounts ?? []).map((stock) => stock.thing)],
      frameId: frameOf(act.installed, (start.place ?? act.spaceId) as SpaceId),
    };
    const available =
      start.amounts?.every(
        ({ thing, quantity }) =>
          usableResource(state, findEntity(state.entities, thing))?.quantity === quantity,
      ) ?? true;
    const physical = placement.items.length > 0 || placement.spaceId !== act.spaceId;
    const next = physical ? placePlayer(accepted.state, holding.by, placement) : accepted.state;
    if (!available || !next || placement.items.some((id) => isAsh(state, id)))
      return recordFact(act, {
        ok: false,
        code: "start-unavailable",
        reason: "The things or place for this start are unavailable.",
      });
    const places =
      placement.spaceId !== act.spaceId
        ? observedMove(
            policy,
            act,
            state,
            next,
            act.spaceId,
            placement.spaceId as SpaceId,
            "from-body",
          )
        : undefined;
    return recordFact(
      act,
      {
        ...accepted,
        state: rememberPlacement(next, holding.by, places),
        fact: physical ? { ...fact, placement } : fact,
      },
      {
        receipt,
        ...(places && { places }),
        holding,
        ...(shuffled && { randomState: serializeNamedRandomState(shuffled.randomState) }),
      },
    );
  },
  replay: {
    [VISITOR_COMMONS]: (state, payload) =>
      replayFact(state, payload, gameFactOf, (at, fact) => {
        const next = { ...at, games: applyGameFact(at.games, fact, at.simulationTime) };
        if (fact.action === "game-ended" && isRecord(payload) && isRecord(payload.battleHarm)) {
          const { changes, criticalHealth } = payload.battleHarm;
          if (Array.isArray(changes) && typeof criticalHealth === "number")
            return replayHarm(next, changes as HarmChange[], criticalHealth);
          if (typeof payload.battleHarm.refusal !== "string")
            throw new DomainValidationError("battleHarm", "invalid battle outcome");
        }
        if ((fact.action !== "game-start" && fact.action !== "game-join") || !fact.placement)
          return next;
        const by = fact.action === "game-start" ? fact.players[0] : fact;
        const placed = by && placePlayer(next, by, fact.placement);
        if (!placed) throw new DomainValidationError("placement", "invalid player placement");
        return rememberPlacement(placed, by, isRecord(payload) ? payload.places : undefined);
      }),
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
