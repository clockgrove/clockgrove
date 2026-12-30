import type { Light } from "@clockgrove/client";

/** The existing tile, sound bed and reader categories for the two kinds of visibility. */
export function lightCategory(light: Light) {
  return light === "ambient" ? "daylight" : light === "illuminated" ? "lantern" : light;
}

export {
  buildView,
  decodeAnswer,
  decodeSeen,
  type Light,
  type SeenPerson,
  type SeenThing,
  type View,
  type Way,
} from "@clockgrove/client";
