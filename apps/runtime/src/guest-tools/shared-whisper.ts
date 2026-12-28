import { visitorMatches } from "@clockgrove/kernel";
import { guestCommands } from "./listed-families.js";
import { text, ticket } from "./schema.js";
import { after, defineSharedTool, SharedRefusal } from "./shared-play.js";

defineSharedTool({
  name: "shared_whisper",
  commands: ["visitor.whisper"],
  keyed: true,
  description: `Whisper to one person here, by the id a look listed in people; only they perceive it.${after}`,
  properties: { token: text, personId: text, text, ticket },
  optional: ["ticket"],
  run: async ({ scopeOf, lookAt, perform }, args) => {
    const token = args.token!;
    const scope = await scopeOf(token);
    const matches = visitorMatches((await lookAt(token, scope)).people, args.personId!);
    const person = matches.length === 1 ? matches[0] : undefined;
    if (typeof person?.name !== "string")
      throw new SharedRefusal({
        ok: false,
        status: 422,
        error: "unknown-id",
        reason: guestCommands.get("visitor.whisper")?.unlisted,
      });
    const payload = {
      text: args.text,
      recipient: { kind: "persona", personaId: person.id },
    };
    return perform(token, scope, "whisper", payload, person.name, args.ticket);
  },
});
