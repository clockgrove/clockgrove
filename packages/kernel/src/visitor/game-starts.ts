import type { SpaceId, SpatialFrameId } from "@clockgrove/contracts";
import {
  type AssignedStart,
  borneBy,
  clearExposure,
  createWorldState,
  findEntity,
  type GameDeclaration,
  type GameFact,
  type GamePerson,
  isBorne,
  type OpenGame,
  type PlayerStart,
  relocated,
  type StartPlacement,
  samePerson,
  type VisitorBody,
  type WorldState,
} from "@clockgrove/domain";
import { initialNeeds, withPlacedBody } from "./bodies.js";
import { exposed } from "./light.js";
import { playerBodyAssignment } from "./player-profile.js";

export function availableStarts(game: GameDeclaration, open?: OpenGame) {
  const { starts } = game;
  if (!starts) return [];
  const pool =
    open?.since === undefined
      ? starts.initial
      : "reserved" in starts.late
        ? starts.late.reserved
        : [];
  return pool.filter((start) => !open?.assignments?.some((row) => row.start.id === start.id));
}

export function choices(game: GameDeclaration, open?: OpenGame) {
  return game.starts?.allocation.by === "choice" && open?.since === undefined
    ? { startIds: availableStarts(game, open).map((start) => start.id) }
    : {};
}

export function admission(
  game: GameDeclaration,
  by: GamePerson,
  startId?: string,
  open?: OpenGame,
) {
  const no = (reason: string) => ({ ok: false, code: "start-unavailable", reason }) as const;
  const { starts } = game;
  if (!starts) return startId === undefined ? undefined : no("This game has no choice of starts.");
  if (open?.since !== undefined && "refuse" in starts.late) return no(starts.late.refuse);
  if (open?.assignments?.some((row) => samePerson(row.by, by)))
    return no("You already had a start.");
  const pool = availableStarts(game, open);
  if (!pool.length) return no("There are no more starts.");
  if (starts.allocation.by === "choice" && open?.since === undefined)
    return pool.some((one) => one.id === startId) ? undefined : no("Choose an available start.");
  return startId === undefined ? undefined : no("This start is assigned.");
}

export function ownStart(open: OpenGame, by: GamePerson): PlayerStart | undefined {
  return open.assignments?.find((row) => samePerson(row.by, by))?.start;
}

function needsForSeat(state: WorldState, body: VisitorBody): VisitorBody {
  const enabled = playerBodyAssignment(state, body)?.needs;
  const { needs, needsBeforeGame, ...rest } = body;
  const ordinary = needsBeforeGame ? needsBeforeGame.saved : needs;
  if ((enabled ?? !!ordinary) === !!needs) return body;
  if (needsBeforeGame)
    return ordinary
      ? { ...rest, needs: { ...ordinary, integratedAt: state.simulationTime } }
      : rest;
  return needs
    ? { ...rest, needsBeforeGame: { saved: { ...clearExposure(needs), worn: [] } } }
    : { ...rest, needsBeforeGame: {}, needs: initialNeeds(state) };
}

/** A seat can pause needs. Restore them without charging the interval spent in another body. */
// package-export
export function settleSeatNeeds(
  state: WorldState,
  facts: readonly (GameFact | AssignedStart)[],
): WorldState {
  if (
    !facts.some(
      ({ action }) =>
        action === "assigned-start" ||
        action === "game-ended" ||
        action === "game-inactive" ||
        action === "game-give-up",
    )
  )
    return state;
  if (
    !state.visitors ||
    (!state.visitors.some((b) => b.needsBeforeGame) &&
      !state.games?.open.some((game) => game.assignments?.some((row) => row.needs !== undefined)))
  )
    return state;
  const visitors = state.visitors.map((body) => needsForSeat(state, body));
  return visitors.some((body, i) => body !== state.visitors![i]) ? { ...state, visitors } : state;
}

/** Both admission and replay use the recorded allocation, never a fresh draw or a new pack. */
export function applyPlayerStart(state: WorldState, fact: AssignedStart): WorldState | undefined {
  const { by, start, gameId } = fact;
  const { games } = state;
  const open = games?.open.find((row) => row.gameId === gameId);
  if (
    !games ||
    !open ||
    !open.players.some((player) => player.status === "playing" && samePerson(player, by)) ||
    open.assignments?.some((row) => row.start.id === start.id || samePerson(row.by, by))
  )
    return;
  return createWorldState(
    settleSeatNeeds(
      {
        ...state,
        games: {
          ...games,
          open: games.open.map((game) =>
            game === open
              ? {
                  ...game,
                  assignments: [
                    ...(game.assignments ?? []),
                    { by, start, ...(fact.needs !== undefined && { needs: fact.needs }) },
                  ],
                }
              : game,
          ),
        },
      },
      [fact],
    ),
  );
}

/** Move the body and its existing possessions together, without inventing an exit crossing. */
export function placePlayer(
  state: WorldState,
  by: GamePerson,
  placement: StartPlacement,
): WorldState | undefined {
  const { visitors } = state;
  const body = visitors?.find((one) => samePerson(one, by));
  if (!visitors || !body?.spaceId) return;
  const spaceId = placement.spaceId as SpaceId;
  const holder = { kind: "persona", personaId: body.personaId } as const;
  const items = new Set(placement.items);
  const moving = new Set<string>();
  for (const id of items) {
    const item = findEntity(state.entities, id);
    if (
      !item ||
      !exposed(item) ||
      item.heldBy ||
      isBorne(state, id) ||
      state.fastenings?.bars?.some((b) => b.objectId === id || b.targetId === id) ||
      state.fastenings?.braces.some((brace) => brace.objectId === id)
    )
      return;
    if (item.spaceId !== spaceId) moving.add(id);
  }
  let placed = body;
  if (spaceId !== body.spaceId) {
    if (borneBy(state, holder)) return;
    for (const item of state.entities)
      if (
        item.heldBy?.kind === "persona" &&
        item.heldBy.personaId === by.personaId &&
        item.spaceId !== spaceId
      )
        moving.add(item.objectId);
    const turn =
      1 + visitors.reduce((n, v) => (v.personaId === by.personaId ? Math.max(n, v.turn) : n), 0);
    placed = {
      ...body,
      spaceId,
      turn,
      moves: (body.moves ?? 0) + 1,
      ...(body.needs && { needs: clearExposure(body.needs) }),
    };
  }
  const entities = moving.size
    ? relocated(state, moving, { spaceId, frameId: placement.frameId as SpatialFrameId })
    : state.entities;
  if (!entities) return;
  const next = {
    ...state,
    entities: items.size
      ? entities.map((item) => (items.has(item.objectId) ? { ...item, heldBy: holder } : item))
      : entities,
  };
  return placed === body ? createWorldState(next) : withPlacedBody(next, placed);
}
