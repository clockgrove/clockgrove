import { sentenceName } from "@clockgrove/contracts";
import type { GuestFamily } from "../family.js";
import { list, message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    examining: true;
  }
}

export const examiningGuestFamily: GuestFamily<"examining"> = {
  id: "examining",
  /** What a close look told, whether it was named or the player's own words became it. */
  answered({ value }) {
    if (Array.isArray(value.sounds)) {
      const sounds = value.sounds.map((sound: string) =>
        /[.!?…]$/u.test(sound.trimEnd()) ? sound : `${sound.trimEnd()}.`,
      );
      const found = list(value.found).map(
        (thing) => `You find ${sentenceName(thing as Parameters<typeof sentenceName>[0])}.`,
      );
      const heard = [...sounds, ...found];
      return {
        text: heard.length ? `You listen. ${heard.join(" ")}` : "You listen but hear nothing.",
      };
    }
    const examined = message(value.examined);
    if (!examined) return undefined;
    if (typeof value.actText === "string")
      return { examined, text: `${value.actText} ${examined.text}` };
    if (value.listening) return { examined, text: `You listen. ${examined.text}` };
    const name = sentenceName(examined as Parameters<typeof sentenceName>[0]);
    return { examined, text: `You look closely at ${name}. ${examined.text}` };
  },
};
