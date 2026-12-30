import type { BrowserScope } from "@clockgrove/contracts";
import { guestCitation } from "./guest-citations.js";
import { DayFeedRefusedError, type PostgreSqlWorldStatusReader } from "./observation.js";

/** One finished in-world day's edition of the world's paper, drawn from its public day feed. */
export interface GuestEdition {
  readonly paper: { readonly name: string; readonly masthead: string };
  readonly day: number;
  readonly items: readonly {
    readonly rank: number;
    readonly category: string;
    readonly text: string;
    readonly eventIds: readonly string[];
    readonly names: readonly { readonly id: string; readonly name: string }[];
  }[];
}

// Decision: a front page short enough for short headlines; the day feed itself is bounded at 100
// events (#1856).
export const LEAD_ITEMS = 10;

/** A day the world cannot print: not yet finished, or a world that keeps no days. */
export class EditionRefusedError extends Error {
  constructor(
    readonly code: "day_not_finished" | "no_day_length",
    readonly reason: string,
  ) {
    super(reason);
  }
}

/** One published event: its own sentence in the day's public feed. */
export interface PublishedEvent {
  readonly eventId: string;
  readonly category: string;
  readonly text: string;
}

/** The why of each cited event a finished day's public feed holds, its causes within that feed. */
export interface PublishedCitations {
  readonly day: number;
  readonly events: readonly (PublishedEvent & {
    readonly why: { readonly causes: readonly PublishedEvent[]; readonly missed?: true };
  })[];
}

async function finishedDay(reader: PostgreSqlWorldStatusReader, scope: BrowserScope, day: bigint) {
  try {
    return await reader.readFinishedDay(scope, day);
  } catch (error) {
    if (error instanceof DayFeedRefusedError && error.code === "no_day_length")
      throw new EditionRefusedError("no_day_length", "This world keeps no in-world days.");
    if (error instanceof DayFeedRefusedError && error.code === "day_not_finished")
      throw new EditionRefusedError(
        "day_not_finished",
        `Day ${day} has not finished; the world is on day ${error.currentDay}.`,
      );
    throw error;
  }
}

/** The edition for a finished `day`, derived on read; nothing is stored and no model is called. */
export async function readEdition(
  reader: PostgreSqlWorldStatusReader,
  scope: BrowserScope,
  day: bigint,
): Promise<GuestEdition> {
  const { feed, named, policy } = await finishedDay(reader, scope, day);
  // Only what the pack names publicly: its spaces, and entities neither grouped nor hidden.
  const names = new Map<string, string>([
    ...(policy?.spaces ?? []).map((space) => [space.id, space.name] as const),
    ...(policy?.entities ?? [])
      .filter((entity) => !entity.group && !entity.discoverBy)
      .map((entity) => [entity.id, entity.name] as const),
  ]);
  return {
    paper: policy?.gazette ?? {
      name: `The ${scope.worldId} Gazette`,
      masthead: `Public news of ${scope.worldId}, one in-world day at a time.`,
    },
    day: Number(day),
    items: feed.slice(0, LEAD_ITEMS).map((item, index) => ({
      rank: index + 1,
      category: item.category,
      text: item.text,
      eventIds: item.sourceEventIds.map(guestCitation),
      names: (named.get(item.id) ?? []).flatMap((id) => {
        const name = names.get(id);
        return name === undefined ? [] : [{ id, name }];
      }),
    })),
  };
}

/**
 * Resolves an edition's citations for any guest, joined or not: each of `eventIds` that `day`'s
 * public feed holds, with the chain of its recorded causes that the same feed holds. Ids outside it
 * are left out, so hidden and unknown ids are indistinguishable.
 */
export async function readCitations(
  reader: PostgreSqlWorldStatusReader,
  scope: BrowserScope,
  day: bigint,
  eventIds: readonly string[],
): Promise<PublishedCitations> {
  const { feed, events } = await finishedDay(reader, scope, day);
  const cited = new Map(
    feed.flatMap((item) => item.sourceEventIds.map((id) => [guestCitation(id), id] as const)),
  );
  const published = (eventId: string | undefined) => {
    const event =
      eventId !== undefined && cited.has(guestCitation(eventId)) ? events.get(eventId) : undefined;
    return (
      event && { eventId: guestCitation(eventId!), category: event.category, text: event.text }
    );
  };
  return {
    day: Number(day),
    events: [...new Set(eventIds)].flatMap((citation) => {
      const eventId = cited.get(citation);
      if (!eventId) return [];
      const event = published(eventId);
      if (!event) return [];
      const causes: PublishedEvent[] = [];
      const seen = new Set([citation]);
      let cause = events.get(eventId)?.cause;
      for (let parent = published(cause); parent && !seen.has(parent.eventId); ) {
        seen.add(parent.eventId);
        causes.push(parent);
        cause = events.get(cause!)?.cause;
        parent = published(cause);
      }
      return [{ ...event, why: { causes, ...(cause && { missed: true as const }) } }];
    }),
  };
}
