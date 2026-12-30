import { readFile } from "node:fs/promises";
import { z } from "zod";
import { pictureRules } from "../../../infra/media-factory.js";
import { picturePiece } from "../../contracts/src/painting.js";
import { findEntity, isCharacter, type WorldState } from "../../domain/src/index.js";
import { succeed, unreadable } from "../../simulator/cli/envelope.js";

type Vocabulary = Record<string, readonly string[]>;
type Visible = {
  visitor: Vocabulary;
  things: Record<string, Vocabulary>;
  places: Record<string, Vocabulary>;
};

const selection = pictureRules.extend({
  pieces: z.record(z.string(), z.string().min(1)),
});

/** Resolve each pack value in isolation, including states absent at genesis. */
export async function lookCoverage(file: string, visible: Visible, state: WorldState) {
  let look: z.infer<typeof selection>;
  try {
    look = selection.parse(JSON.parse(await readFile(file, "utf8")));
  } catch (error) {
    return unreadable("INPUT_UNREADABLE", "--look", String(error));
  }
  const keys = new Set(Object.keys(look.pieces));
  const facts = new Set(look.facts);
  const coverage: {
    kind: string;
    id: string;
    fact: string;
    value: string;
    piece: string;
    fallback: boolean;
    illuminated?: string;
  }[] = [];
  function add(kind: Parameters<typeof picturePiece>[1], id: string, vocabulary: Vocabulary) {
    const family = kind === "place" ? undefined : look.families?.[id];
    for (const fact of facts) {
      if (!Object.hasOwn(vocabulary, fact)) continue;
      for (const value of vocabulary[fact]!) {
        const resolve = (light: string) =>
          picturePiece(keys, kind, id, [{ fact, value }], family, light);
        const piece = resolve("daylight");
        const illuminated = kind === "place" ? resolve("illuminated") : piece;
        coverage.push({
          kind,
          id,
          fact,
          value,
          piece,
          fallback: !piece.includes("@"),
          ...(illuminated !== piece && { illuminated }),
        });
      }
    }
  }
  add("visitor", "visitor", visible.visitor);
  for (const [id, vocabulary] of Object.entries(visible.things)) {
    const entity = findEntity(state.entities, id);
    add(entity && isCharacter(entity) ? "inhabitant" : "thing", id, vocabulary);
  }
  for (const [id, vocabulary] of Object.entries(visible.places)) add("place", id, vocabulary);
  return succeed({ ...visible, coverage });
}
