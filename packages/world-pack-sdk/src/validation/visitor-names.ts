import { visitorNameKey } from "@clockgrove/domain";
import type { Report } from "../errors.js";

// Inspect spellings before text() rejects outer whitespace, so that even a stray
// space can be diagnosed alongside the declaration it would shadow.
export class VisitorNames {
  private readonly first = new Map<string, { name: string; path: string }>();

  /** Whether the name is free of a conflict, which is reported. */
  add(name: unknown, path: string, report: Report): boolean {
    if (typeof name !== "string") return true;
    const key = visitorNameKey(name);
    const prior = this.first.get(key);
    if (!prior) this.first.set(key, { name, path });
    // Several things can have the same label, and members repeat their group.
    else if (prior.name !== name) {
      report(
        "INVALID_POLICY",
        path,
        `${JSON.stringify(name)} at ${path} conflicts with ${JSON.stringify(prior.name)} at ${prior.path}`,
      );
      return false;
    }
    return true;
  }
}
