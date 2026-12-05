import { worldEventVersion } from "@clockgrove/domain";
import type { WorldPackIssue } from "../errors.js";
import type { ValidatedWorldPack } from "../manifest/types.js";

/**
 * Advisory findings on a validated pack; none refuses it or changes its artifact.
 * `UNKNOWN_EVENT_VERSION`: an event trigger names a world event type at a version other than its one
 * current version, so the rule never fires. Triggers on types outside the world vocabulary are not
 * judged here.
 */
export function lintWorldPack(
  pack: Pick<ValidatedWorldPack, "rules" | "ruleEntries">,
): WorldPackIssue[] {
  return pack.rules.flatMap((rule, index) => {
    const { trigger } = rule;
    if (trigger.kind !== "event") return [];
    const current = worldEventVersion(trigger.eventType);
    if (current === undefined || current === trigger.eventVersion) return [];
    return [
      {
        code: "UNKNOWN_EVENT_VERSION",
        path: `${pack.ruleEntries[index]?.path}#rule.trigger.eventVersion`,
        message: `${trigger.eventType}@${trigger.eventVersion} is not a version of ${trigger.eventType}; its version is ${current}, so the rule never fires`,
      },
    ];
  });
}
