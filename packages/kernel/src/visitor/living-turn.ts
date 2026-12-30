// package-export: *
import { decodeOpaqueId, type SpaceId, type WorldPersonaId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { sensesOf, visitorsOf } from "./bodies.js";
import { type LivingScene, livingLook } from "./living-look.js";
import type { VisitorMap } from "./map.js";
import type { VisitorRefusal } from "./rooms.js";
import { lookAsVisitor } from "./scene.js";
import { nameReading } from "./things.js";

type Visitor = { readonly id: string; readonly name: string; readonly kind: "visitor" };
type TurnAnswer = {
  gameId: WorldState["worldId"];
  guestId: WorldPersonaId;
  living: true;
  turn: 0;
  moves: number;
  score: 0;
  outcome: "playing";
  look: Omit<LivingScene["view"], "entities"> & {
    entities: (LivingScene["view"]["entities"][number] | LivingScene["made"][number])[];
  };
  visibleFacts?: NonNullable<LivingScene["lighting"]["visibleFacts"]>;
  lightWords?: string;
  light: LivingScene["lighting"]["light"];
  lightLeft?: LivingScene["lighting"]["lightLeft"];
  inventory: LivingScene["carried"];
  people: (
    | Visitor
    | { id: string; name: string; kind: "inhabitant"; proper?: true; article?: string }
  )[];
};

/** The media factory reads a game answer. A living world has no turn or score to report.
 * The caller supplies only visitors the observer recognises. */
export function livingTurnAnswer(
  { view, ways, residents, made, lighting, carried }: LivingScene,
  worldId: WorldState["worldId"],
  personaId: WorldPersonaId,
  moves: number,
  visitors: readonly Visitor[],
): TurnAnswer {
  return {
    gameId: worldId,
    guestId: personaId,
    living: true,
    turn: 0,
    moves,
    score: 0,
    outcome: "playing",
    look: {
      ...view,
      exits: ways,
      entities: [...view.entities.filter(({ id }) => !residents.has(id)), ...made],
    },
    light: lighting.light,
    ...(lighting.lightWords && { lightWords: lighting.lightWords }),
    ...(lighting.visibleFacts && { visibleFacts: lighting.visibleFacts }),
    ...(lighting.lightLeft && { lightLeft: lighting.lightLeft }),
    inventory: carried,
    people: [
      ...visitors,
      ...view.entities.flatMap(({ id, name, ...item }) =>
        residents.has(id) ? [{ id, name, ...nameReading(item), kind: "inhabitant" as const }] : [],
      ),
    ],
  };
}

/** Observe each space independently at genesis. No join, travel, discovery or lighting action
 * should affect the next view. Keep the space id even for darkness and entry refusals. */
export function* newcomerTurns(
  state: WorldState,
  policy: VisitorMap,
  place?: string,
): Generator<{ spaceId: SpaceId } & (VisitorRefusal | { ok: true; answer: TurnAnswer })> {
  const bodies = visitorsOf(state);
  const observer = {
    personaId: decodeOpaqueId("scene-newcomer", "WorldPersonaId"),
    senses: sensesOf(bodies, undefined),
  };
  const possessions = bodies.held();
  for (const { id } of policy.spaces) {
    if (place !== undefined && id !== place) continue;
    const anchor = decodeOpaqueId(id, "SpaceId");
    const view = lookAsVisitor(policy, anchor, state, possessions, observer);
    if (!view.ok) {
      yield { spaceId: anchor, ...view };
      continue;
    }
    const scene = livingLook({ state, sight: { policy, anchor, observer, possessions }, view });
    yield {
      spaceId: anchor,
      ok: true,
      answer: livingTurnAnswer(scene, state.worldId, observer.personaId, 0, []),
    };
  }
}
