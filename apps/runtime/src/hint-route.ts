import type { VisitorOffer } from "@clockgrove/application";
import type { GameDeclaration, OpenGame } from "@clockgrove/domain";
import { canonicalSerialize, hintPosition } from "@clockgrove/kernel";
import type { SightedRead } from "./visitor-looks/family.js";

// Compare public command operands. Only a freshly generated step supplies words and progress.
export function importedStep(
  read: SightedRead,
  open: OpenGame,
  config: NonNullable<GameDeclaration["walkthroughHints"]>,
  candidates: Iterable<VisitorOffer>,
) {
  const { observer } = read.sight;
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
    const { schemaVersion: _, ...payload } = step.payload;
    if (canonicalSerialize([step.type, payload]) === target.command) return step;
  }
  return undefined;
}
