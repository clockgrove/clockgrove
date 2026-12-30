import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";

import { guestLabel } from "@clockgrove/domain";
import type { PlayerMention } from "@clockgrove/persistence";
import type { VisitorReads } from "./routes/visitor-read.js";
import type { RuntimeScope } from "./types.js";

declare module "./routes/visitor-read.js" {
  interface VisitorReads {
    /** The world's players, only to take their names out of what a model is sent. */
    playerMentions?(
      scope: RuntimeScope,
      context: TrustedExecutionContext,
    ): Promise<readonly PlayerMention[]>;
  }
}

/** The names the comic maker replaces with labels before it asks a model. */
export async function comicPlayers(
  reads: VisitorReads,
  scope: RuntimeScope,
  context: TrustedExecutionContext,
) {
  const players = (await reads.playerMentions?.(scope, context)) ?? [];
  return players.flatMap(({ personaId, playerName }) => playerName ?? guestLabel(personaId) ?? []);
}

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
            ? {
                caption: item.speech.text,
                speaker: item.speech.speaker.name,
                kind: item.speech.speaker.kind,
              }
            : { caption: item.text },
        ),
      };
  }
  const page = await reads.notebook?.(scope, context, {});
  if (!page || !("entries" in page)) return undefined;
  const entries = page.entries.slice(-PANELS);
  return {
    sourceEvents: entries.map((entry) => entry.eventId),
    moments: entries.map((entry) => ({
      caption: entry.text,
      ...(entry.kind === "told" && { speaker: entry.by.name, kind: entry.by.kind }),
    })),
  };
}
