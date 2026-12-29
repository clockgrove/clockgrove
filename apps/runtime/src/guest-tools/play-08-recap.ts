import { GUEST_PERCEPTIONS_ROUTE } from "../guest-shared.js";
import { ending } from "./game-goals.js";
import { definePlayTool, refuse } from "./play.js";
import { FILE_WORDS, list, message, text } from "./schema.js";

/** How much of the past a recap tells: enough to pick up a scene, in one short answer. */
const RECAP_ITEMS = 20;

definePlayTool({
  name: "play_recap",
  description:
    `Where the player is and what they were doing, to pick up after a break: \`look\`, the \`games\` they play with their score and what would end each, and \`latest\`, the last ${RECAP_ITEMS} things they perceived, oldest first, with eventIds for play_why. Your own acts and outcomes are in acts. Pass earlierAct as beforeAct for older acts. It takes no time, and what is new since your last call still comes with the next look. With a notebook, pass \`earlier\` as \`before\` to read the preceding page. Pass \`at\` with an eventId from your recap or "last" for the scene before leaving or stepping out. These looks are read-only.` +
    FILE_WORDS,
  properties: { token: text, beforeAct: text, before: text, at: text },
  optional: ["beforeAct", "before", "at"],
  readOnly: true,
  async run(shared, { token, beforeAct, before, at }) {
    const scope = await shared.scopeOf(token!);
    if (at !== undefined) {
      if (before !== undefined || beforeAct !== undefined)
        throw refuse("Choose either at or before.");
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
      acts,
      earlierAct,
      earlier,
    } = await shared.observe(
      GUEST_PERCEPTIONS_ROUTE,
      token!,
      scope,
      {
        latest: RECAP_ITEMS,
        ...(before !== undefined ? { before } : { attempts: true }),
      },
      { recent: RECAP_ITEMS, ...(beforeAct !== undefined && { beforeAct }) },
    );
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
      acts,
      ...(earlierAct !== undefined && { earlierAct }),
      ...(Array.isArray(attempts) && { attempts }),
      ...(typeof earlier === "string" && { earlier }),
    };
  },
});
