import { GUEST_PERCEPTIONS_ROUTE } from "../guest-shared.js";
import { ending } from "./game-goals.js";
import { definePlayTool, refuse } from "./play.js";
import { list, message, text } from "./schema.js";

/** How much of the past a recap tells: enough to pick up a scene, in one short answer. */
const RECAP_ITEMS = 20;

definePlayTool({
  name: "play_recap",
  description: `Where the player is and what they were doing, to pick up after a break: \`look\`, the \`games\` they play with their score and what would end each, and \`latest\`, the last ${RECAP_ITEMS} things they perceived, oldest first, with eventIds for play_why. It takes no time, and what is new since your last call still comes with the next look. With a notebook, pass \`earlier\` as \`before\` to read the preceding page. Pass \`at\` with an eventId from your recap or "last" for the scene before leaving or stepping out. These looks are read-only.`,
  properties: { token: text, before: text, at: text },
  optional: ["before", "at"],
  readOnly: true,
  async run(shared, { token, before, at }) {
    const scope = await shared.scopeOf(token!);
    if (at !== undefined) {
      if (before !== undefined) throw refuse("Choose either at or before.");
      const { past } = await shared.observe(GUEST_PERCEPTIONS_ROUTE, token!, scope, {
        latest: RECAP_ITEMS,
        at,
      });
      if (!message(past)) throw refuse("No such look in your recap.");
      return { historical: true, look: past, games: [], latest: [] };
    }
    const look = await shared.lookAt(token!, scope);
    const {
      opening,
      items: latest,
      attempts,
      earlier,
    } = await shared.observe(GUEST_PERCEPTIONS_ROUTE, token!, scope, {
      latest: RECAP_ITEMS,
      ...(before !== undefined ? { before } : { attempts: true }),
    });
    // Someone invited only to watch plays no game.
    const { playing } = look.watching
      ? { playing: [] }
      : await shared.observe("/v1/runtime/visitors/games", token!, scope);
    return {
      ...(typeof opening === "string" && { opening }),
      look,
      games: list(playing).map(({ endsWhen, ...game }) => ({
        ...game,
        endsWhen: list(endsWhen).map(ending),
      })),
      latest,
      ...(Array.isArray(attempts) && { attempts }),
      ...(typeof earlier === "string" && { earlier }),
    };
  },
});
