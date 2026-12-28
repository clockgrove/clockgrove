import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
export const command = fileURLToPath(new URL("../clockgrove-media", import.meta.url));
export const file = (name) =>
  readFileSync(new URL("../../media-desk/test/fixtures/" + name, import.meta.url));
export const art = JSON.parse(file("painting/answers.json"));
export const answer = art.cave[0];
export const ink = JSON.parse(file("pictures/ink/picture/look.json"));
export const files = Object.fromEntries(
  Object.values(ink.pieces).map((path) => [
    path,
    file("pictures/ink/picture/" + path).toString("base64"),
  ]),
);
export const ambience = {
  kind: "ambience",
  answer,
  files,
  look: {
    ...ink,
    radio: {
      narrator: "luna",
      voices: {},
      inhabitant: "orion",
      visitor: "thalia",
      places: { "Long cave": { ambience: "wind", floor: "stone" } },
      things: {},
      sounds: {},
    },
  },
};
