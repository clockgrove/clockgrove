import { worldEventVersion } from "@clockgrove/domain";
import { unsortedMaterials } from "../elements.js";
import type { WorldPackIssue } from "../errors.js";
import type { ValidatedWorldPack } from "../manifest/types.js";
import type { NameReading } from "../visitor-policy.js";

/**
 * Advisory findings on a validated pack; none refuses it or changes its artifact.
 * `UNKNOWN_EVENT_VERSION`: an event trigger names a world event type at a version other than its one
 * current version, so the rule never fires. Triggers on types outside the world vocabulary are not
 * judged here.
 * `MATERIAL_UNSORTED`: no element class sorts a material the facts name, so fire, water, heat and cold
 * leave the things made of it alone.
 */
export function lintWorldPack(
  pack: Pick<
    ValidatedWorldPack,
    "rules" | "ruleEntries" | "facts" | "elementClasses" | "nameFinding"
  >,
): WorldPackIssue[] {
  const unsorted = unsortedMaterials(pack.facts ?? [], pack.elementClasses ?? []).map(
    (material) => ({
      code: "MATERIAL_UNSORTED",
      path: "manifest.elementClasses",
      message: `no element class sorts ${JSON.stringify(material)}; fire, water, heat and cold leave it alone`,
    }),
  );
  const rules = pack.rules.flatMap((rule, index) => {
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
  return [...rules, ...unsorted, ...(pack.nameFinding ? [pack.nameFinding] : [])];
}

export function lintEntityNames(
  entities: readonly (NameReading & { readonly name: string })[],
  path: string,
): WorldPackIssue | undefined {
  const bare = entities.filter(({ proper, article }) => !proper && article === undefined);
  const [first, ...others] = new Set(bare.map(({ name }) => name));
  if (first === undefined) return;
  const list = [`“You lit ${first}.”`, ...others].join(", ");
  return {
    code: "MISSING_ARTICLE",
    path,
    message: `Check these names for a missing article: ${list} — add article, or set proper to true if the name stands alone.`,
  };
}
