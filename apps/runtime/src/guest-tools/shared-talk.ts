import { validSpeechText } from "@clockgrove/application";
import { text, ticket } from "./schema.js";
import { after, defineSharedTool, SharedRefusal } from "./shared-play.js";

defineSharedTool({
  name: "shared_talk",
  description: `Talk aloud to one resident here, by the id a look listed in residents; whoever is near hears both of you. They answer from what they know and may do what you ask, or decline: outcome.reply is their words and outcome.act what became of it. After a pending answer, send the same words with its talkId.${after}`,
  properties: { token: text, personId: text, text, talkId: text, ticket },
  optional: ["talkId", "ticket"],
  run: async ({ scopeOf, lookAt, talk }, args) => {
    const token = args.token!;
    const scope = await scopeOf(token);
    const resident = (await lookAt(token, scope)).residents?.find(({ id }) => id === args.personId);
    if (resident === undefined)
      throw new SharedRefusal({
        ok: false,
        status: 422,
        error: "unknown-id",
        reason: "That is not a resident the current look lists. Look again and use one of its ids.",
      });
    if (!validSpeechText(args.text))
      throw new SharedRefusal({
        ok: false,
        status: 422,
        error: "invalid-speech",
        reason: "Speech is 1 to 512 well-formed characters, not only spaces.",
      });
    return talk(token, scope, resident, args.text, args.talkId, args.ticket);
  },
});
