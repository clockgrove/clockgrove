import type { CommandId, SpaceId } from "@clockgrove/contracts";
import type { WorldEntity, WorldState } from "@clockgrove/domain";
import { type BeliefPolicy, cognitionTime, type RelationshipPolicy } from "@clockgrove/kernel";
import { decodeCanonicalNode } from "../canonical-node.js";
import type { JournalEventDraft } from "../journal.js";
import type { EncodedPartitionState } from "../partition-state.js";
import { familiesRecording } from "../visitor/registered.js";
import {
  perceivePage,
  perceiveWorldCognition,
  physicalSources,
  type WorldCommandPerceptions,
  type WorldPerceptionPolicy,
} from "../world-perception.js";

export function holdsAll(state: WorldState, ids: readonly string[]): boolean {
  // Whoever is in this place of the world is there; the rest are in others and perceive nothing here.
  if (state.place !== undefined) return true;
  const held = new Set<string>(state.entities.map(({ objectId }) => objectId));
  return ids.every((id) => held.has(id));
}

/** The space of each thing in `ids` that `thing` finds. */
export function spacesOf(
  ids: readonly string[],
  thing: (id: string) => Pick<WorldEntity, "spaceId"> | undefined,
): ReadonlyMap<string, SpaceId> {
  return new Map(
    ids.flatMap((id) => {
      const spaceId = thing(id)?.spaceId;
      return spaceId === undefined ? [] : [[id, spaceId] as const];
    }),
  );
}

/**
 * The perceptions of a command's events, folded from the state the kernel stepped from, each episode
 * with the holder or shelter it is evidence about, for the post-commit pass to revise beliefs from, and, under a
 * relationship policy, each perception with the food holder its observer seeks and where the command
 * left the world, for the pass to revise relationships from. A failure, or a fold that does not reach
 * the kernel's own revision, leaves the drafts absent: a failing cognition path never refuses a
 * physical command.
 */
export function commandPerceptions(
  declared: {
    readonly policy: WorldPerceptionPolicy;
    readonly beliefs?: BeliefPolicy;
    readonly relationships?: RelationshipPolicy;
  },
  before: WorldState,
  after: Pick<EncodedPartitionState, "revision" | "simulationTime">,
  events: readonly JournalEventDraft[],
  commandId: CommandId,
): WorldCommandPerceptions {
  try {
    const options = { seekingFood: declared.relationships?.relationships === true };
    const folded = events.some((event) => familiesRecording(event.type).length > 0)
      ? perceivePage(
          before,
          physicalSources(events.map((draft) => ({ ...draft, commandId }))),
          declared.policy,
          options,
        )
      : perceiveWorldCognition(
          before,
          events.map((draft) => ({
            eventId: draft.eventId,
            commandId,
            kernelEvent: decodeCanonicalNode(
              (draft.payload as { kernelEvent: never }).kernelEvent,
            ) as never,
          })),
          declared.policy,
          options,
        );
    if (folded.state.revision !== after.revision) return declared;
    return {
      ...declared,
      perceptions: folded.perceptions,
      end: {
        simulationTime: cognitionTime(after.simulationTime),
        commandId,
        ownerDeaths: folded.ownerDeaths,
      },
    };
  } catch {
    return declared;
  }
}
