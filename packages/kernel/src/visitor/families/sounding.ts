import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    sounding: true;
  }
}

export const soundingFamily: VisitorFamily<"sounding"> = {
  id: "sounding",
  lengths: { sound: 0 },
};
