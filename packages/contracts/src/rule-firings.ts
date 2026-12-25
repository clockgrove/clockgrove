import { type BrowserScope, decodeBrowserScope } from "./browser-protocol.js";
import { decodeRuleFiringId, type RuleFiringId } from "./ids.js";
import type { CommandReceipt, JsonValue } from "./journal-records.js";
import { exactKeys, literalVersion, record } from "./validation.js";

/** One follow-up page matches the native rule pass's 64-firing page. */
export const RULE_FIRING_CHILD_PAGE = 64;

export interface RuleFiringReadRequest {
  readonly scope: BrowserScope;
  readonly ruleFiringId: RuleFiringId;
  readonly after?: RuleFiringId;
}

export function decodeRuleFiringReadRequest(value: unknown): RuleFiringReadRequest {
  const path = "ruleFiringRead";
  const v = record(value, path);
  exactKeys(
    v,
    ["version", "tenantId", "worldId", "timelineId", "spaceId", "ruleFiringId"],
    ["after"],
    path,
  );
  literalVersion(v.version, 1, `${path}.version`);
  const { tenantId, worldId, timelineId, spaceId } = v;
  return Object.freeze({
    scope: decodeBrowserScope({ tenantId, worldId, timelineId, spaceId }),
    ruleFiringId: decodeRuleFiringId(v.ruleFiringId, `${path}.ruleFiringId`),
    ...(v.after === undefined ? {} : { after: decodeRuleFiringId(v.after, `${path}.after`) }),
  });
}

export type RuleFiringValue =
  | { readonly type: "integer"; readonly value: string }
  | { readonly type: "string"; readonly value: string }
  | { readonly type: "boolean"; readonly value: boolean };

export interface RuleFiringEvaluation {
  readonly bindings: readonly { readonly name: string; readonly value: RuleFiringValue }[] | null;
  readonly condition: readonly { readonly path: string; readonly value: RuleFiringValue }[] | null;
  readonly budget: {
    readonly maxDepth: number;
    readonly maxFanout: number;
    readonly cooldownMs: string;
    readonly lastFiredAt: string | null;
    readonly candidateIntents: number | null;
  };
}

/** One recorded intent or suppression and a page of firings triggered by its command. */
export interface RuleFiringView {
  readonly version: 1;
  readonly ruleFiringId: RuleFiringId;
  readonly ruleId: string;
  readonly ruleVersion: number;
  readonly triggerCommandId: string;
  readonly simulationTime: string;
  readonly depth: number;
  readonly trigger: {
    readonly kind: string;
    readonly key: string;
    readonly firedAt: string;
    /** For a character's rule, `key` is its perception's ID; this names it and the event perceived. */
    readonly perceived?: { readonly characterId: string; readonly eventId: string };
  };
  readonly evidence: {
    readonly firingKey: string;
    readonly outcome: string;
    readonly eventIds: readonly string[];
    readonly ordinal: number;
    readonly evaluation: RuleFiringEvaluation;
  };
  readonly intent: {
    readonly intentKey: string;
    readonly commandType: string;
    readonly commandVersion: number;
    readonly command?: JsonValue;
  } | null;
  readonly commandId: string | null;
  readonly disposition: "pending" | "committed" | "refused" | "suppressed";
  readonly reason: string | null;
  readonly commandReceipt: Omit<CommandReceipt, "committedEventIds"> | null;
  readonly childFiringIds: readonly RuleFiringId[];
  readonly after: RuleFiringId | null;
}
