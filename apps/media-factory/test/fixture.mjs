import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
export const command = fileURLToPath(new URL("../clockgrove-media", import.meta.url));
export const file = (name) =>
  readFileSync(new URL("../../media-desk/test/fixtures/" + name, import.meta.url));
export const art = JSON.parse(file("painting/answers.json"));
const cave = (number) => [
  { kind: "place", words: "Long cave" },
  { kind: "way", words: "Bat hall" },
  { kind: "thing", words: "Coin", number },
  { kind: "thing", words: "Rope" },
];
const lantern = (pieces) => JSON.stringify({ light: "lantern", pieces });
art.readings = {
  board: lantern([
    ...cave(2),
    { kind: "thing", words: "Chest" },
    { kind: "thing", words: "Key", holder: "Chest" },
  ]),
  cave: lantern(cave(2)),
  caveMisread: lantern(cave(3)),
};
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
