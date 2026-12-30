import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";

import type { VisitorReads } from "./routes/visitor-read.js";
import type { RuntimeScope } from "./types.js";
import { lettered } from "./world-media.js";

// The checked comic maker letters three to six panels. Read only the player's latest page.
const PANELS = 6;
const LEAST = 3;

export async function story(
  reads: VisitorReads,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
) {
  if (context.callerKind === "person" && context.personaId && context.worldMembershipId) {
    const page = await reads.guestPerceptions?.(scope, context, { latest: PANELS });
    if (page && page.items.length >= LEAST)
      return {
        sourceEvents: page.items.flatMap((item) => item.eventIds),
        moments: page.items.map((item) =>
          "speech" in item
            ? { caption: lettered(item.speech.text), speaker: item.speech.speaker.name }
            : { caption: lettered(item.text) },
        ),
      };
  }
  const page = await reads.notebook?.(scope, context, {});
  if (!page || !("entries" in page)) return undefined;
  const entries = page.entries.slice(-PANELS);
  return {
    sourceEvents: entries.map((entry) => entry.eventId),
    moments: entries.map((entry) => ({
      caption: lettered(entry.text),
      ...(entry.kind === "told" && { speaker: entry.by.name }),
    })),
  };
}
