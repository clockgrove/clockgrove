import { NO_FILE, NOT_OPENED } from "../../player-media.js";
import type { GuestFamily, GuestOpening } from "../family.js";
import { withFile } from "../opened-file.js";

declare module "../family.js" {
  interface GuestFamilies {
    bringing: true;
  }
}

const GONE = "What was shown or played here can't be read any more.";

const open: GuestOpening["open"] = async (shared, token, eventId, presents) => {
  try {
    const scope = await shared.scopeOf(token);
    const play = { event: eventId, ...(presents !== undefined && { presents }) };
    const { ok: _ok, ...opened } = await shared.observe(
      "/v1/runtime/media/open",
      token,
      scope,
      play,
    );
    const { gone, ...file } = await withFile(opened, () =>
      shared.send("runtime", "/v1/runtime/media/file", token, { version: 1, ...scope, ...play }),
    );
    return { ...file, ...(gone && { gone: { words: opened.words } }) };
  } catch (error) {
    // The play stands, whatever became of the file; its words are in the feed or a repeat.
    const refusal = shared.refusalOf(error);
    const media = { reason: refusal?.reason ?? NO_FILE };
    return { media, ...(refusal?.error === NOT_OPENED.error && { gone: {} }) };
  }
};

export const bringingGuestFamily: GuestFamily<"bringing"> = {
  id: "bringing",
  // A player's thing (`brought`) can be erased and the author's (`media`) torn up: neither is kept.
  erased: { brought: GONE, media: GONE },
  opening: { open },
  answered({ value, events }) {
    const played = events.find(({ type }) => type === "visitor.media");
    return {
      ...(typeof value.brought === "string" && { thingId: value.brought }),
      ...(played && { eventId: played.eventId }),
    };
  },
};
