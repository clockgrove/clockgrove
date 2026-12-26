// package-export: *

import type { Elements, WorldBehaviorPolicy, WorldState } from "@clockgrove/domain";
import {
  type ElementAct,
  type ElementRules,
  type ElementWorld,
  stepElements,
} from "../elements.js";

/** Reach and consent are checked by the acting family. An act consumes no exposure interval. */
export function actOnElements(
  rules: ElementRules,
  before: Elements,
  world: ElementWorld,
  act: ElementAct,
) {
  return stepElements(rules, before, world, act, "immediate");
}

/**
 * One barrier of world time. The scheduler must stop at each deadline, so a later weather
 * segment is never applied retroactively. Empty time before the deadline does no work.
 */
export function advanceElements(
  rules: ElementRules,
  before: Elements,
  world: ElementWorld,
  state: WorldState,
  policy: WorldBehaviorPolicy,
  integratedAt: bigint,
) {
  const dueAt = integratedAt + policy.decisionIntervalMs;
  if (state.simulationTime !== dueAt) return;
  const rain = state.weather.rainIntensity > 0;
  const temperature = state.environment?.temperatureBand;
  const chill = temperature === "freezing" || temperature === "cold" ? temperature : undefined;
  return stepElements(rules, before, world, undefined, {
    rain,
    sun: !rain && !chill && state.environment?.lightBand === "bright",
    ...(chill && { chill }),
  });
}
