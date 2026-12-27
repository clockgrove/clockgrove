import { visitorNameKey } from "@clockgrove/domain";
import { fail } from "../errors.js";
import { isRecord, type Rec } from "./shape.js";

// Inspect spellings before text() rejects outer whitespace, so that even a stray
// space can be diagnosed alongside the declaration it would shadow.
function records(value: unknown, visit: (record: Rec, index: number) => void) {
  if (Array.isArray(value))
    value.forEach((item, i) => {
      if (isRecord(item)) visit(item, i);
    });
}

export class VisitorNames {
  private readonly first = new Map<string, { name: string; path: string }>();

  add(name: unknown, path: string) {
    if (typeof name !== "string") return;
    const key = visitorNameKey(name);
    const prior = this.first.get(key);
    if (!prior) this.first.set(key, { name, path });
    // Several things can have the same label, and members repeat their group.
    else if (prior.name !== name)
      fail(
        "INVALID_POLICY",
        path,
        `${JSON.stringify(name)} at ${path} conflicts with ${JSON.stringify(prior.name)} at ${prior.path}`,
      );
  }

  checkPolicy(raw: Rec, path: string) {
    records(raw.spaces, (room, i) => {
      const at = `${path}.spaces[${i}]`;
      this.add(room.name, `${at}.name`);
      const exits = new VisitorNames();
      records(room.exits, (exit, j) => exits.add(exit.name, `${at}.exits[${j}].name`));
    });
    records(raw.entities, (item, i) => {
      const at = `${path}.entities[${i}]`;
      this.add(item.name, `${at}.name`);
      this.add(item.group, `${at}.group`);
    });
  }
}
