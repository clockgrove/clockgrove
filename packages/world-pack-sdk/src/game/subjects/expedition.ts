import { fail } from "../../errors.js";
import { exact, text } from "../../validation/shape.js";
import { code, positive, reference } from "../parsing.js";
import type { GameSubject } from "../subject.js";
import { refusePlayedCharacters } from "./characters.js";

declare module "../subject.js" {
  interface PrivateGameRules {
    readonly expedition?: {
      readonly lightId: string;
      readonly treasureId: string;
      readonly source: string;
      readonly hazard: string;
      readonly capacity: number;
      readonly goal: string;
      readonly litWarning: string;
      readonly darkWarning: string;
      readonly retreat: string;
      readonly urgent: string;
    };
  }
}

export const expedition: GameSubject<"expedition"> = {
  kinds: ["expedition"],
  whole: true,
  order: 0,
  parse(value, path, { spaces, entities }) {
    const rules = exact(
      value,
      [
        "lightId",
        "treasureId",
        "source",
        "hazard",
        "capacity",
        "goal",
        "litWarning",
        "darkWarning",
        "retreat",
        "urgent",
      ],
      [],
      path,
      code,
    );
    const lightId = reference(rules.lightId, `${path}.lightId`, entities);
    const treasureId = reference(rules.treasureId, `${path}.treasureId`, entities);
    if (lightId === treasureId)
      fail(code, `${path}.treasureId`, "expected distinct expedition items");
    const source = reference(rules.source, `${path}.source`, spaces);
    const hazard = reference(rules.hazard, `${path}.hazard`, spaces);
    if (source === hazard) fail(code, `${path}.source`, "expected a safe fuel source");
    const capacity = positive(rules.capacity, `${path}.capacity`);
    // Bound the fuel and reservoir dimensions of exhaustive expedition search.
    if (capacity > 6) fail(code, `${path}.capacity`, "expected at most six units");
    return {
      lightId,
      treasureId,
      source,
      hazard,
      capacity,
      goal: text(rules.goal, `${path}.goal`, code),
      litWarning: text(rules.litWarning, `${path}.litWarning`, code),
      darkWarning: text(rules.darkWarning, `${path}.darkWarning`, code),
      retreat: text(rules.retreat, `${path}.retreat`, code),
      urgent: text(rules.urgent, `${path}.urgent`, code),
    };
  },
  settle: {
    order: 1,
    check: (parsed, _, game) => refusePlayedCharacters({ expedition: parsed }, game),
  },
};
