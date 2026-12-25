import { readVisitorLeft } from "../../visitor-left.js";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    playing: true;
  }
  interface LookReads {
    /** Who left the photo, recording or film a visitor names, and when (`shared_who_left`). */
    visitorLeft(target: string, before?: string): ReturnType<typeof readVisitorLeft>;
  }
}

export const playingLookFamily: LookFamily<"playing"> = {
  id: "playing",
  reads: {
    visitorLeft: ({ client, ...read }, target, before) =>
      readVisitorLeft(client, { ...read, personaId: read.visitor.personaId }, target, before),
  },
};
