import type { SpaceId } from "@clockgrove/contracts";
import type { EnvironmentPolicy, WorldState } from "@clockgrove/domain";
import { ambientDark } from "./light.js";
import { type CarryingMap, visitorFactRecord } from "./loads.js";
import type { VisitorMap } from "./map.js";
import { factInWords } from "./plain-facts.js";
import { visitorSpace } from "./rooms.js";
import { declaredFacts, placeElementFacts } from "./sensed-facts.js";

function exposure(policy: CarryingMap, state: WorldState, id: string) {
  const sky = visitorFactRecord(policy, id, "sky");
  const light = visitorFactRecord(policy, id, "light");
  const covered = sky?.value === "covered" || state.elements?.covered?.includes(id);
  const open = !sky?.secret && !covered;
  const room = visitorSpace(policy, id);
  const phaseLight = open && !ambientDark(room, state) && !light ? state.environment : undefined;
  const phase = phaseLight?.phase;
  const phrases = policy.phaseLightWords;
  const words = light?.secret
    ? undefined
    : (room?.lightWords ??
      (phase && phrases && Object.hasOwn(phrases, phase) ? phrases[phase] : undefined));
  return { sky, light, open, phaseLight, words };
}

/** A pack's phrase for the room line, independent of the visitor's means of seeing. */
export function placeLightWords(policy: VisitorMap, state: WorldState, spaceId: SpaceId) {
  return exposure(policy, state, spaceId).words;
}

function conditions(
  policy: CarryingMap,
  state: WorldState,
  id: string,
  environment?: EnvironmentPolicy,
) {
  const { sky, light, phaseLight, words } = exposure(policy, state, id);
  const conditions: { fact: string; value: string; words: string; values: readonly string[] }[] =
    [];
  if (!light?.secret && typeof light?.value === "string") {
    const value = light.value;
    conditions.push({
      fact: "light",
      value,
      words: words ? `You are ${words}.` : factInWords("light", value).words,
      values: [value],
    });
  } else if (phaseLight) {
    const { phase, lightBand } = phaseLight;
    conditions.push({
      fact: "light",
      value: lightBand,
      words: words ? `You are ${words}.` : `It is ${phase}. The light is ${lightBand}.`,
      values: [...new Set(environment?.phases?.map((item) => item.lightBand) ?? [lightBand])],
    });
  }

  const elements = placeElementFacts(policy, state, id, ["sight"]);
  const currentSky = elements.find(({ fact }) => fact === "sky")?.value;
  if (!sky?.secret && typeof currentSky === "string") {
    conditions.push({
      fact: "sky",
      value: currentSky,
      words: factInWords("sky", currentSky).words,
      values: [currentSky],
    });
  }
  const water = elements.find(({ fact }) => fact === "water");
  if (water && typeof water.value === "string") {
    const body = state.elements?.waters?.find((item) => item.spaceId === id);
    const values = body
      ? [
          ...new Set(
            body.levels.map((_, level) =>
              level === 0 ? "none" : level >= body.deepAt ? "deep" : "shallow",
            ),
          ),
        ]
      : [water.value];
    conditions.push({ fact: "water", value: water.value, words: water.words, values });
  }
  for (const { fact, value, words } of declaredFacts(
    policy,
    id,
    {
      weather: ["sight"],
      ground: ["sight"],
      grip: ["sight"],
      passages: ["sight"],
      footing: ["sight"],
    },
    ["sight"],
  )) {
    if (typeof value === "string") conditions.push({ fact, value, words, values: [value] });
  }
  return conditions;
}

/** Conditions for an observer who can see the current place. */
export function visiblePlace(policy: VisitorMap, state: WorldState, spaceId: SpaceId) {
  return conditions(policy, state, spaceId).map(({ fact, value, words }) => ({
    subject: "here",
    fact,
    value,
    words,
    senses: ["sight"] as const,
  }));
}

/** All public place readings available over the pack's day and weather cycle. */
export function placeVocabulary(
  policy: VisitorMap,
  state: WorldState,
  environment?: EnvironmentPolicy,
): Record<string, Record<string, readonly string[]>> {
  const rainy = environment?.weatherSegments?.some((segment) => (segment.rainIntensity ?? 0) > 0);
  return Object.fromEntries(
    policy.spaces.map(({ id }) => {
      const readings = conditions(policy, state, id, environment);
      const vocabulary = Object.fromEntries(readings.map(({ fact, values }) => [fact, values]));
      // An exposed place can get rain later even when there is no sky reading now.
      const { sky, open } = exposure(policy, state, id);
      if (
        open &&
        (sky?.value === undefined || sky.value === "clear") &&
        !state.elements?.fixedSkies?.some(([space]) => space === id)
      ) {
        const wet = rainy || vocabulary.sky?.includes("rain");
        if (sky?.value === "clear") vocabulary.sky = wet ? ["clear", "rain"] : ["clear"];
        else if (wet) vocabulary.sky = ["rain"];
      }
      return [id, vocabulary];
    }),
  );
}
