import type { ThingElements, WorldElements, WorldState } from "@clockgrove/domain";
import { type CarryingMap, visitorFact, visitorFactRecord } from "./loads.js";
import { type FactSense, type FactValue, factInWords } from "./plain-facts.js";

/** One fact a player learned by the senses that told it. */
// package-export
export interface ExaminedFact {
  readonly fact: string;
  readonly senses: readonly FactSense[];
  readonly value: FactValue;
  readonly words: string;
}

/** A material reading never includes the setter, elapsed burn time or sealed rules. */
// package-export
export function sensedElements(
  thing: ThingElements,
  fuel: WorldElements["fuels"][number] | undefined,
  available: readonly FactSense[],
): ExaminedFact[] {
  const facts: ExaminedFact[] = [];
  const tell = (fact: string, value: string | number, words: string, ...by: FactSense[]) => {
    const senses = available.filter((sense) => by.includes(sense));
    if (senses.length) facts.push({ fact, value, words, senses });
  };
  const { heat, wetness, ash, holds, amount = 0 } = thing;
  if (wetness === "soaked") tell("wetness", wetness, "It is soaked through.", "sight", "touch");
  else tell("wetness", wetness, `It feels ${wetness}.`, "touch");
  switch (heat) {
    case "cold":
    case "warm":
      tell("heat", heat, `It feels ${heat}.`, "touch");
      break;
    case "frozen":
      tell("heat", heat, "It is frozen.", "sight", "touch");
      break;
    case "hot":
      if (fuel?.material === "wax")
        tell("heat", heat, "It is hot and has gone soft.", "sight", "touch");
      else tell("heat", heat, "It is hot to the touch.", "touch");
      break;
    case "burning":
      tell("heat", heat, "It is burning.", "sight", "touch", "smell");
      break;
    case "charred":
      if (ash) tell("heat", heat, "It has burned to ash.", "sight", "touch", "smell");
      else tell("heat", heat, "It is charred.", "sight", "smell");
      break;
  }
  if (!ash && fuel?.capacity !== undefined) {
    tell(
      "holds",
      holds ?? "nothing",
      holds ? `It holds ${holds}.` : "It is empty.",
      "sight",
      "touch",
    );
    tell("amount", amount, `It holds ${amount} of ${fuel.capacity} measures.`, "sight");
  }
  return facts;
}

const EXPOSURE = {
  sky: ["sight", "hearing"],
  water: ["sight", "touch"],
} as const;

export function declaredFacts(
  policy: CarryingMap,
  subject: string,
  channels: Readonly<Record<string, readonly FactSense[]>>,
  available: readonly FactSense[],
  current?: Readonly<Record<string, string | undefined>>,
): ExaminedFact[] {
  return Object.entries(channels).flatMap(([fact, by]) => {
    const record = visitorFactRecord(policy, subject, fact);
    const senses = available.filter((sense) => by.includes(sense));
    const value = current?.[fact] ?? record?.value;
    if (!senses.length || record?.secret || value === undefined) return [];
    return [{ fact, senses, ...factInWords(fact, value as FactValue) }];
  });
}

/** A moving water mark overrides the pack even when the last water has drained. */
// package-export
export function placeElementFacts(
  policy: CarryingMap,
  state: WorldState,
  spaceId: string,
  available: readonly FactSense[],
): ExaminedFact[] {
  const { elements } = state;
  const sky =
    visitorFact(policy, spaceId, "sky") ??
    elements?.fixedSkies?.find(([id]) => id === spaceId)?.[1];
  const raining =
    sky === "rain" ||
    (sky !== "sun" &&
      sky !== "covered" &&
      !elements?.covered?.includes(spaceId) &&
      state.weather?.rainIntensity > 0);
  const water =
    elements?.water.find(([id]) => id === spaceId)?.[1] ??
    (elements?.waters?.some((body) => body.spaceId === spaceId) ? "none" : undefined);
  const channels = sky === "sun" ? { ...EXPOSURE, sky: ["sight"] as const } : EXPOSURE;
  return declaredFacts(policy, spaceId, channels, available, {
    sky: raining ? "rain" : sky === "sun" ? "sun" : undefined,
    water,
  });
}
