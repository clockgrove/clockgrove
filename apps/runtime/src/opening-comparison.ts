import { beliefWords, type CognitiveEventDraft, decodeBeliefRevised } from "@clockgrove/contracts";
import { positionAt, type WorldEvent, type WorldState } from "@clockgrove/domain";
import { gameFacts } from "./game-facts.js";

interface Outcome {
  run: { finalState: WorldState };
  cognitiveEvents: { draft: CognitiveEventDraft }[];
}
interface Alternative extends Outcome {
  id: string;
  hash: string;
  skipRule: string;
  occurrence: number;
  firstDifference: {
    index: number;
    simulationTime: bigint;
    actual: string | null;
    alternative: string | null;
  } | null;
}
export interface OpeningRecord extends Outcome {
  startState: WorldState;
  run: { finalState: WorldState; events: (WorldEvent & { eventId: string })[] };
  alternatives?: Alternative[];
}

// Select arrival facts only. Never forward a private run, draft, or the live player's history.
export function openingComparison(
  record: OpeningRecord,
  policy: Parameters<typeof gameFacts>[1],
  stances: Parameters<typeof gameFacts>[2],
) {
  function outcome({ run: { finalState: state }, cognitiveEvents }: Outcome) {
    const cast = gameFacts({ revisions: new Map(), witnesses: new Map() }, policy, stances).view(
      state,
    ).characters;
    const characters = new Map(
      cast.map(({ actor, facts }) => [
        actor,
        facts.map(({ words, status }) => ({ words, status })),
      ]),
    );
    const latest = new Map<string, ReturnType<typeof decodeBeliefRevised>>();
    for (const { draft } of cognitiveEvents) {
      if (draft.type !== "BeliefRevised") continue;
      const belief = decodeBeliefRevised(draft.payload);
      latest.set(belief.beliefId, belief);
    }
    for (const belief of latest.values()) {
      const actor = belief.provenance.ownerActorId;
      const beliefs = characters.get(actor) ?? [];
      beliefs.push({ words: beliefWords(belief), status: belief.status });
      characters.set(actor, beliefs);
    }
    return {
      characters: Array.from(characters, ([actor, beliefs]) => ({ actor, beliefs })),
      entities: state.entities.map(
        ({ objectId, spaceId, locationId, pose, movement, containment, resource }) => ({
          objectId,
          spaceId,
          locationId,
          containerId: containment?.containerId,
          frame: pose.frameId,
          coordinates: (movement?.status === "active"
            ? positionAt(movement.segment, state.simulationTime)
            : pose.coordinates
          ).map(String),
          ...(resource && {
            resource: { kind: resource.kind, quantity: String(resource.quantity) },
          }),
        }),
      ),
      latches: state.fastenings?.latches,
    };
  }
  return {
    actual: outcome(record),
    alternatives: (record.alternatives ?? []).map((choice) => {
      const { id, hash, firstDifference } = choice;
      return {
        id,
        hash,
        skipRule: choice.skipRule,
        occurrence: choice.occurrence,
        unchanged: firstDifference === null,
        firstDifference: firstDifference && {
          ...firstDifference,
          simulationTime: String(firstDifference.simulationTime),
        },
        outcome: outcome(choice),
      };
    }),
  };
}
