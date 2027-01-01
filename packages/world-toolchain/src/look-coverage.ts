import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { pictureRules } from "../../../infra/media-factory.js";
import { pictureFont, readPictureAsset } from "../../../infra/picture-font.js";
import { pictureSelector, pictureShows } from "../../contracts/src/painting.js";
import { findEntity, isCharacter, type WorldState } from "../../domain/src/index.js";
import { succeed, unreadable } from "../../simulator/cli/envelope.js";

type Vocabulary = Record<string, readonly string[]>;
type Visible = {
  visitor: Vocabulary;
  things: Record<string, Vocabulary>;
  places: Record<string, Vocabulary>;
};

const selection = pictureRules.extend({
  font: z.unknown().optional(),
  pieces: z.record(z.string(), z.string().min(1)),
});

/** Resolve pack readings together, including states absent at genesis. */
export async function lookCoverage(file: string, visible: Visible, state: WorldState) {
  let look: z.infer<typeof selection>;
  try {
    look = selection.parse(JSON.parse(await readFile(file, "utf8")));
    await pictureFont(look.font, (path) => readPictureAsset(dirname(file), path));
    for (const key of Object.keys(look.backdropLettering ?? {}))
      if (!Object.hasOwn(look.pieces, key))
        throw new Error("backdropLettering names no backdrop " + key);
  } catch (error) {
    return unreadable("INPUT_UNREADABLE", "--look", String(error));
  }
  const select = pictureSelector(new Set(Object.keys(look.pieces)));
  const facts = new Set(look.facts);
  type Reading = { fact: string; value: string };
  const coverage: ({
    kind: string;
    id: string;
    piece: string;
    fallback: boolean;
    illuminated?: string;
  } & (Reading | { readings: Reading[]; lettered: Reading[] }))[] = [];
  function add(kind: Parameters<typeof select>[0], id: string, vocabulary: Vocabulary) {
    const family = kind === "place" ? undefined : look.families?.[id];
    const names = [...facts].filter((fact) => Object.hasOwn(vocabulary, fact));
    // Advance past each chosen fact so alternatives for one fact never occur together.
    function visit(start: number, prior: Reading[]) {
      for (let index = start; index < names.length; index++) {
        const fact = names[index]!;
        for (const value of vocabulary[fact]!) {
          const readings = [...prior, { fact, value }];
          const piece = select(kind, id, readings, family);
          const illuminated =
            kind === "place" ? select(kind, id, readings, family, "illuminated") : piece;
          const lettered = readings.filter((reading) => !pictureShows(piece, reading));
          coverage.push({
            kind,
            id,
            piece,
            ...(prior.length ? { readings, lettered } : { fact, value }),
            fallback: lettered.length > 0,
            ...(illuminated !== piece && { illuminated }),
          });
          visit(index + 1, readings);
        }
      }
    }
    visit(0, []);
  }
  add("visitor", "visitor", visible.visitor);
  for (const [id, vocabulary] of Object.entries(visible.things)) {
    const entity = findEntity(state.entities, id);
    add(entity && isCharacter(entity) ? "inhabitant" : "thing", id, vocabulary);
  }
  for (const [id, vocabulary] of Object.entries(visible.places)) add("place", id, vocabulary);
  return succeed({ ...visible, coverage });
}
