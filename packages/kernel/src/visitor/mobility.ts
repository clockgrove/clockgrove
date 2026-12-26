// package-export: *

import {
  decidePossessionAct,
  type PossessionAct,
  type PossessionAnswer,
} from "./possession-acts.js";
import type { InstalledMap, MobilityAction, MobilityState, Visitor } from "./possessions.js";
import { visitorFamilies } from "./registered.js";

type Rule = (act: PossessionAct, action: MobilityAction) => PossessionAnswer;

const rules = new Map<MobilityAction["kind"], Rule>();

function ruleOf(kind: MobilityAction["kind"]): Rule {
  const known = rules.get(kind);
  if (known) return known;
  const given = visitorFamilies().flatMap(({ possessions }) => possessions?.[kind] ?? []);
  if (given.length !== 1) throw new Error(`${given.length} visitor families decide ${kind}.`);
  const rule = given[0] as Rule;
  rules.set(kind, rule);
  return rule;
}

/** Decide against one locked projection. Only a complete success returns a replacement. */
export function decideVisitorMobility(
  policy: InstalledMap,
  current: MobilityState,
  visitor: Visitor,
  action: MobilityAction,
) {
  return decidePossessionAct(policy, current, visitor, action, (act) =>
    ruleOf(action.kind)(act, action),
  );
}
