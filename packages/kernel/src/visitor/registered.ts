import * as listed from "./families.list.js";
import type { VisitorFamily, VisitorFamilyId } from "./family.js";

/** Every file in families/, as scripts/source-lists.mjs lists them. */
export function visitorFamilies(): readonly VisitorFamily<VisitorFamilyId>[] {
  const families: {
    readonly [Id in VisitorFamilyId as `${Id}Family`]: VisitorFamily<Id>;
  } = listed;
  return Object.entries(families).flatMap(([name, family]) =>
    name.endsWith("Family") ? [family] : [],
  );
}
