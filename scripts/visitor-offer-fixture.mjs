import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function assertOfferGuard(files, problems) {
  const file = "packages/application/src/visitor/families/using.ts";
  // Leave the import in place but hand the family the unfiltered scene.
  const bypass = files.get(file).replace("offers: offersFrom(", "offers: (");
  assert.notEqual(bypass, files.get(file));
  const planted = new Map(files).set(file, bypass);
  assert(
    problems(planted).includes(`${file}: build offers through offersFrom`),
    "the visitor family check must refuse a builder that bypasses canOfferMatter",
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { visitorFamilyFiles, visitorFamilyProblems } = await import(
    "./check-visitor-families.mjs"
  );
  assertOfferGuard(await visitorFamilyFiles(process.cwd()), visitorFamilyProblems);
}
