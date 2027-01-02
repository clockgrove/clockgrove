import type { VisitorFamily } from "../family.js";

declare module "../family.js" {
  interface VisitorFamilies {
    sounding: true;
  }
}

export const soundingFamily: VisitorFamily<"sounding"> = {
  id: "sounding",
  timeless: ["sound"],
  lengths: { sound: 0 },
};
