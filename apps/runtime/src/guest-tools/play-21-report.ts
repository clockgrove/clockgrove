import { definePlayTool } from "./play.js";
import { key, text } from "./schema.js";

definePlayTool({
  name: "play_report",
  description:
    "Privately report another player to the people running this world. Pass their personId from play_look and optionally one of their eventIds you perceived and a short note. Choose a new requestId for each report and reuse it only to retry. Tell the player when received is true. Check play_notices for a reply.",
  properties: {
    token: text,
    personId: text,
    eventId: text,
    note: { ...text, maxLength: 500 },
    requestId: key,
  },
  optional: ["eventId", "note"],
  run: async ({ required, scopeOf }, { token, personId, eventId, note, requestId }) =>
    required("runtime", "/v1/runtime/moderation/report", token, {
      version: 1,
      ...(await scopeOf(String(token))),
      personId,
      eventId,
      note,
      requestId,
    }),
});
