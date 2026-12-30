import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";

import type { VisitorReads } from "./routes/visitor-read.js";
import type { RuntimeScope } from "./types.js";

// The checked comic maker letters three to six panels. Read only the player's latest page.
const PANELS = 6;
const LEAST = 3;
// The factory letters no longer caption.
const CAPTION = 200;

/** One caption the factory can letter, cut between words. */
export function lettered(text: string) {
  const flat = text.normalize("NFC").trim().replace(/\s+/gu, " ");
  if (flat.length <= CAPTION) return flat;
  const cut = flat.slice(0, CAPTION);
  const end = cut.lastIndexOf(" ");
  // One very long word, or a script without spaces, is cut between characters.
  const kept =
    end > CAPTION / 2 ? cut.slice(0, end) : cut.slice(0, -1).replace(/[\uD800-\uDBFF]$/u, "");
  return kept + "…";
}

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
