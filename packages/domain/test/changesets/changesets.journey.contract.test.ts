// Issue 531: the WorldChangeset contract, through the domain's public validator, against pinned goldens.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { canonicalSerialize, validateWorldChangeset } from "../../src/index.js";
import * as f from "./fixtures.js";

const render = (value: unknown) =>
  `${JSON.stringify(value, (_, v) => (typeof v === "bigint" ? `${v}n` : v), 2)}\n`;

function golden(name: string, value: unknown): void {
  const file = new URL(`../goldens/changesets/${name}.json`, import.meta.url);
  if (process.env["UPDATE_GOLDENS"] === "1") writeFileSync(file, render(value));
  expect(render(value)).toBe(readFileSync(file, "utf8"));
}

describe("WorldChangeset v1", () => {
  it.each([
    ["add-pond", f.addPond, "applicable"],
    ["street-safety", f.streetSafety, "applicable"],
    ["move-occupied-den", f.moveOccupiedDen, "refused"],
    ["move-den-carrying", f.moveDenCarrying, "applicable"],
    ["successor-unanswered", f.successorUnanswered, "needs_answers"],
    ["successor-answered", f.successorAnswered, "applicable"],
    ["mutual-rules", f.mutualRules, "refused"],
  ])("%s validates as pinned", (name, changeset, status) => {
    const result = validateWorldChangeset(changeset, f.input);
    expect(result.status).toBe(status);
    golden(name, result);
  });

  it("refuses each forbidden field, prompt rule, credential and stale base at its path", () => {
    const result = validateWorldChangeset(f.hostile, f.input);
    expect(result.status === "refused" && result.refusals.map((r) => [r.code, r.path])).toEqual([
      ["forbidden_content", "changeset.operations[1].value.sql"],
      ["credential", "changeset.operations[2].apiKey"],
      ["unknown_field", "changeset.extra"],
      ["prompt_rule", "changeset.operations[0].rule"],
      ["base_mismatch", "changeset.base.heads"],
    ]);
  });

  it("refuses more than 256 operations and more than 256 KiB", () => {
    const op = f.moveDenCarrying.operations[0]!;
    const many = { ...f.moveDenCarrying, operations: Array.from({ length: 257 }, () => op) };
    const value = "x".repeat(256 * 1024);
    const bigger = {
      ...f.addPond,
      operations: [...f.addPond.operations, { ...f.hostile.operations[1], value }],
    };
    expect(validateWorldChangeset(many, f.input)).toMatchObject({
      refusals: [{ code: "too_many_operations", path: "changeset.operations" }],
    });
    expect(validateWorldChangeset(bigger, f.input)).toMatchObject({
      refusals: [{ code: "too_large", path: "changeset" }],
    });
  });

  it("is deterministic: same bytes twice and for any authored operation order", () => {
    const once = validateWorldChangeset(f.addPond, f.input);
    const reordered = { ...f.addPond, operations: [...f.addPond.operations].reverse() };
    expect(canonicalSerialize(validateWorldChangeset(f.addPond, f.input))).toBe(
      canonicalSerialize(once),
    );
    expect(canonicalSerialize(validateWorldChangeset(reordered, f.input))).toBe(
      canonicalSerialize(once),
    );
    // The hash is SHA-256 of the normalized form, checked with an independent SHA-256.
    if (once.status !== "applicable") throw new Error("expected applicable");
    const bytes = canonicalSerialize({ schemaVersion: 1, changeset: once.changeset });
    expect(once.changesetHash).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`);
  });

  it("refuses a free-text answer and validating against a moved head gives base_mismatch", () => {
    const freeText = {
      ...f.successorAnswered,
      questions: [{ ...f.successorAnswered.questions[0]!, answer: "only future deaths" }],
    };
    expect(validateWorldChangeset(freeText, f.input)).toMatchObject({
      refusals: [{ code: "question_free_text", path: "changeset.questions[0].answer" }],
    });
    const moved = {
      ...f.input,
      heads: [
        { partitionId: "partition-a", revision: 41n },
        { partitionId: "partition-b", revision: 8n },
      ],
    };
    expect(validateWorldChangeset(f.successorAnswered, moved)).toMatchObject({
      refusals: [{ code: "base_mismatch", path: "changeset.base.heads" }],
    });
  });
});
