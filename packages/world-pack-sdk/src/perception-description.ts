import { PERCEPTION_DESCRIPTION_TOKEN } from "@clockgrove/contracts";
import { fail } from "./errors.js";

export { describePerception, type PerceptionDescriptionInput } from "@clockgrove/contracts";

export function validatePhrase(phrase: string, path: string): void {
  if (/[{}]/u.test(phrase.replace(PERCEPTION_DESCRIPTION_TOKEN, "")))
    fail("INVALID_POLICY", path, "unknown description field or unmatched brace");
}
