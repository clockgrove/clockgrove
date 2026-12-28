import type { GameDeclaration, OpenGame } from "@clockgrove/domain";
import {
  canonicalSerialize,
  hintPosition,
  type VisitorMap,
  visitorHandle,
  visitorItemById,
} from "@clockgrove/kernel";
import type { SightedRead } from "./visitor-looks/family.js";
import type { Step } from "./walkthrough-hints.js";

// Compare public command operands. Only a freshly generated step supplies words and progress.
function signature(policy: VisitorMap, act: Step["act"]) {
  function handle(id: string) {
    const item = visitorItemById(policy, id);
    return item ? visitorHandle(policy, item) : id;
  }
  switch (act.kind) {
    case "move":
      return canonicalSerialize(["visitor.move", { exit: act.exit }]);
    case "wait":
      return canonicalSerialize(["visitor.wait", { minutes: act.minutes }]);
    case "sense":
      return canonicalSerialize(["visitor.sense", { action: act.action }]);
    case "use": {
      const { toolId, targetId, use } = act.action;
      return canonicalSerialize([
        "visitor.use",
        { toolId: handle(toolId), targetId: handle(targetId), use },
      ]);
    }
    default:
      return canonicalSerialize([
        "visitor.mobility",
        {
          action: {
            kind: act.kind,
            objectId: handle(act.objectId),
            ...("containerId" in act && { containerId: handle(act.containerId) }),
          },
        },
      ]);
  }
}

export function importedStep(
  read: SightedRead,
  open: OpenGame,
  config: NonNullable<GameDeclaration["walkthroughHints"]>,
  candidates: Iterable<Step>,
) {
  const { observer, policy } = read.sight;
  const key = hintPosition(
    read.state,
    open,
    { ...read.visitor, principalId: read.authorization.principalId },
    observer.senses,
  );
  if (!key) return;
  const matches = config.route?.filter((step) => step.at === key.at);
  const target =
    matches?.length === 1 ? matches[0] : matches?.find((step) => step.elapsedMs === key.elapsedMs);
  if (!target) return;
  let remaining = config.maxAttempts;
  for (const step of candidates) {
    if (remaining-- <= 0) return;
    if (signature(policy, step.act) === target.command) return step;
  }
  return undefined;
}
