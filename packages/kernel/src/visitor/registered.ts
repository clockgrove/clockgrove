import * as listed from "./families.js";
import type { VisitorFamily, VisitorFamilyId } from "./family.js";

/** The families in the list. A family whose file exists but isn't listed does not compile here. */
export function visitorFamilies(): readonly VisitorFamily<VisitorFamilyId>[] {
  const families: {
    readonly [Id in VisitorFamilyId as `${Id}Family`]: VisitorFamily<Id>;
  } = listed;
  return Object.entries(families).flatMap(([name, family]) =>
    name.endsWith("Family") ? [family] : [],
  );
}
