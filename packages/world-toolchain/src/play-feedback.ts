import type { JournalEventDraft, LockedPartitionState } from "../../application/src/index.js";
import { VISITOR_DECISION } from "../../application/src/visitor/events.js";
import { encounterKey } from "../../application/src/world-command/resident-decision.js";
import {
  type GameFact,
  type gameFactOf,
  samePerson,
  type UndoneFact,
} from "../../domain/src/index.js";
import type { VisitorPolicy } from "../../world-pack-sdk/src/index.js";
import type { Options, Step } from "./play-api.js";
import type { person } from "./play-world.js";

export function answers(
  policy: VisitorPolicy,
  revision: bigint,
  choices: Options["choices"],
): LockedPartitionState["characterAnswers"] {
  if (!choices) return;
  const gameCharacters = (policy.residentDecisions ?? []).flatMap((point) => {
    const input = choices[point.id];
    if (typeof input !== "string") return [];
    const labels = point.choices.filter(
      (c) => c.label.toLowerCase() === input.trim().toLowerCase(),
    );
    const choice =
      point.choices.find((c) => c.id === input) ?? (labels.length === 1 ? labels[0] : undefined);
    return choice
      ? [
          {
            key: encounterKey(point.actorId, point.id),
            action: choice.id,
            modelStatus: "picked" as const,
            reason: "Scripted choice",
          },
        ]
      : [];
  });
  return { revision: String(revision), gameCharacters };
}

export class Feedback {
  readonly facts: (GameFact | UndoneFact)[] = [];
  reason: string | undefined;
  readonly messages: string[] = [];
  readonly points: Step["points"][number][] = [];
  readonly decisions: Step["decisions"][number][] = [];
  constructor(readonly choices?: Options["choices"]) {}
  decision({ type, payload }: JournalEventDraft) {
    if (
      type !== VISITOR_DECISION ||
      !payload ||
      typeof payload !== "object" ||
      !(
        "actorId" in payload &&
        "point" in payload &&
        "choice" in payload &&
        "modelStatus" in payload
      )
    )
      return;
    const { actorId, point, choice, modelStatus } = payload;
    if (typeof actorId === "string" && typeof point === "string" && typeof choice === "string")
      this.decisions.push({
        resident: actorId,
        point,
        choice,
        source: modelStatus === "picked" ? "script" : "fallback",
      });
  }
  award(fact: ReturnType<typeof gameFactOf>, identity: ReturnType<typeof person>) {
    if (fact?.action === "game-start" || fact?.action === "game-points") this.facts.push(fact);
    if (fact?.action === "game-points" && samePerson(fact, identity)) {
      const says = fact.credit?.says ?? fact.points;
      this.points.push({ id: fact.points, worth: fact.worth, says });
      this.messages.push(says);
    }
  }
}
