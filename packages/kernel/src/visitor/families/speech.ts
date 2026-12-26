import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    speech: true;
  }
}

export const speechFamily: VisitorFamily<"speech"> = {
  id: "speech",
  timeless: ["say", "emote", "whisper", "answer"],
  lengths: { say: 0, emote: 0, whisper: 0, answer: 0 },
};
