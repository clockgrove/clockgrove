import { sha256Hex, visitorMatches } from "@clockgrove/kernel";
import { guestTalk } from "./listed-families.js";
import { text, ticket } from "./schema.js";
import { after, defineSharedTool, SharedRefusal } from "./shared-play.js";

defineSharedTool({
  name: "shared_talk",
  act: true,
  description: `Talk aloud to one resident here, by the id a look listed in residents; whoever is near hears both of you. They answer from what they know and may do what you ask, or decline: outcome.reply is their words, with how they know each thing they say in its sources, and outcome.act what became of it. Ask "How do you know?" for the source of what they last said. After a pending answer, send the same words with its talkId.${after}`,
  properties: { token: text, personId: text, text, talkId: text, ticket },
  optional: ["talkId", "ticket"],
  run: async (shared, args, { key }) => {
    const { scopeOf, lookAt } = shared;
    const token = args.token!;
    const scope = await scopeOf(token);
    const matches = visitorMatches((await lookAt(token, scope)).residents ?? [], args.personId!);
    // Ask on the locked command path as well, so the refusal and its
    // original words have a receipt. A changed roster must never turn it into speech.
    if (matches.length > 1)
      return shared.perform(
        token,
        scope,
        "say",
        { text: args.text, actorId: args.personId, clarify: true },
        undefined,
        args.ticket,
      );
    const [resident] = matches;
    if (resident === undefined)
      throw new SharedRefusal({
        ok: false,
        status: 422,
        error: "unknown-id",
        reason: guestTalk.unlisted,
      });
    const refused = guestTalk.refuse({ text: args.text });
    if (refused !== undefined)
      throw new SharedRefusal({
        ok: false,
        status: 422,
        error: refused.code,
        reason: refused.reason,
      });
    // A keyed talk asked again is the same talk, even when the call that began it was lost.
    const talkId = args.talkId ?? (key && `keyed-${sha256Hex(new TextEncoder().encode(key))}`);
    return guestTalk.say(shared, token, scope, resident, args.text!, talkId, args.ticket);
  },
});
