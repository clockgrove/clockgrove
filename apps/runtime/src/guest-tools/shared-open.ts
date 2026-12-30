import { citationOf, openedEvents } from "../guest-citations.js";
import { GUEST_PERCEPTIONS_ROUTE } from "../guest-shared.js";
import { citations, paperDay, readPaper } from "./paper.js";
import { FILE_WORDS, list, text } from "./schema.js";
import { defineSharedTool, SharedRefusal } from "./shared-play.js";

defineSharedTool<{ token: string; eventIds: string[]; day?: number }>({
  name: "shared_open",
  description:
    "Pass an item's eventIds to read the events you perceived and their recorded causes without consuming new items. With a gazette item's day, the ids you did not perceive are read from that day's public feed." +
    FILE_WORDS,
  properties: { token: text, eventIds: citations, day: paperDay },
  optional: ["day"],
  run: async ({ scopeOf, observe }, { token, eventIds, day }, { cited }) => {
    const scope = await scopeOf(token);
    const { events, unknown, unknownEventIndexes } = await observe(
      GUEST_PERCEPTIONS_ROUTE,
      token,
      scope,
      { eventIds },
    );
    if (day === undefined) return { events, ...(unknown && { unknown, unknownEventIndexes }) };
    // A guest that joined later perceived none of an earlier day: the paper's citations are public.
    const perceived = new Set(list(events).map(({ eventId }) => eventId));
    const rest = eventIds.filter((id) => !perceived.has(citationOf(id)));
    if (!rest.length) return { events };
    const paper = await readPaper(() => cited(BigInt(day), rest));
    if ("ok" in paper) throw new SharedRefusal(paper);
    // The paper explains inclusion without claiming the guest saw or heard the event.
    const published = paper.events.map((event) => ({
      ...event,
      why: { ...event.why, reasonCode: "gazette" },
    }));
    return openedEvents(eventIds, [...(events as { eventId: string }[]), ...published]);
  },
  readOnly: true,
});
