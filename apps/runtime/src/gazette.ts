import type { BrowserScope } from "@clockgrove/contracts";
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

/** The edition for a finished `day`, derived on read; nothing is stored and no model is called. */
export async function readEdition(
  reader: PostgreSqlWorldStatusReader,
  scope: BrowserScope,
  day: bigint,
): Promise<GuestEdition> {
  let read: Awaited<ReturnType<PostgreSqlWorldStatusReader["readFinishedDay"]>>;
  try {
    read = await reader.readFinishedDay(scope, day);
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
  const { feed, named, policy } = read;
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
      eventIds: item.sourceEventIds,
      names: (named.get(item.id) ?? []).flatMap((id) => {
        const name = names.get(id);
        return name === undefined ? [] : [{ id, name }];
      }),
    })),
  };
}
