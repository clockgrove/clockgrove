import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import Ajv from "ajv";

const directory = new URL("../../tests/evals/product/", import.meta.url);
const schema = JSON.parse(await readFile(new URL("report.schema.json", directory), "utf8"));
const validate = new Ajv({ allErrors: true }).compile(schema);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const journeyIds = [
  "first-use",
  "observe",
  "converse",
  "investigate",
  "influence",
  "return",
  "author-preview",
  "why",
  "guide",
  "counterfactual-why",
];
const measures = [
  "disclosures",
  "whyAvailability",
  "summaryCitations",
  "textJourneys",
  "actionDiversity",
  "modelFreeLegibility",
];

function freezeDeclaration(value) {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeDeclaration(child);
    Object.freeze(value);
  }
  return value;
}

/** Read the exact predeclared bytes: formatting changes also change the binding. */
export async function readProductRubric(file = new URL("rubric.json", directory), committedBytes) {
  const bytes = await readFile(file);
  if (committedBytes !== undefined) {
    assert(bytes.equals(committedBytes), "rubric differs from the candidate commit");
  }
  const rubric = JSON.parse(bytes);
  assert.equal(rubric.formatVersion, 1, "invalid rubric version");
  assert.equal(rubric.items.length, 13, "rubric must cover all thirteen product rubric items");
  const declared = [];
  rubric.items.forEach((item, index) => {
    assert.equal(item.id, `r${String(index + 1).padStart(2, "0")}`, "invalid rubric item");
    assert.equal(item.sourceItem, index + 1, "invalid product rubric source item");
    assert.equal(typeof item.text, "string");
    assert(item.text.length > 0, "empty rubric item");
    assert(Array.isArray(item.measures), "missing declared measures");
    declared.push(...item.measures);
  });
  assert.deepEqual([...declared].sort(), [...measures].sort(), "invalid declared measures");
  return freezeDeclaration({ rubric, hash: hash(bytes) });
}

function equalKeys(actual, expected, message) {
  assert.deepEqual(Object.keys(actual).sort(), [...expected].sort(), message);
}

export function validateProductReport(report, declaration) {
  assert(validate(report), `invalid product report: ${JSON.stringify(validate.errors)}`);
  assert.equal(report.rubricHash, declaration.hash, "rubric hash mismatch");
  assert.equal(report.items.length, declaration.rubric.items.length, "missing rubric item");
  for (const [index, item] of declaration.rubric.items.entries()) {
    const row = report.items[index];
    assert.equal(row.id, item.id, "rubric order or identity mismatch");
    assert.equal(row.kind, item.measures.length ? "engine" : "human-only", "item kind mismatch");
    if (row.kind === "engine") equalKeys(row.measures, item.measures, "measure mismatch");
  }
  const observed = Object.assign({}, ...report.items.map((item) => item.measures ?? {}));
  assert.equal(
    new Set(observed.whyAvailability.map((item) => item.actionId)).size,
    observed.whyAvailability.length,
    "duplicate visible action",
  );
  assert.deepEqual(
    observed.textJourneys.map((item) => item.journey).sort(),
    [...journeyIds].sort(),
    "each text journey needs its own completion observation",
  );
  assert(
    observed.summaryCitations.citedItems <= observed.summaryCitations.items,
    "cited item count exceeds summary items",
  );
  assert(
    observed.summaryCitations.citations >= observed.summaryCitations.citedItems,
    "citation count cannot cover the claimed items",
  );
  assert(
    observed.actionDiversity.distinctActions <= observed.actionDiversity.actions,
    "distinct actions exceed observed actions",
  );
  return report;
}

/** Observations contain counts/labels only; never transcripts, recordings or credentials. */
export function buildProductReport(candidate, declaration, observations) {
  equalKeys(observations, measures, "missing or unknown engine observations");
  const report = {
    formatVersion: 1,
    candidate,
    rubricHash: declaration.hash,
    provider: "scripted",
    data: "synthetic-fixture",
    humanAssessment: "pending",
    items: declaration.rubric.items.map((item) =>
      item.measures.length
        ? {
            id: item.id,
            kind: "engine",
            measures: Object.fromEntries(item.measures.map((name) => [name, observations[name]])),
          }
        : { id: item.id, kind: "human-only" },
    ),
  };
  // Serialize first so callers cannot mutate observations after validation.
  return validateProductReport(JSON.parse(JSON.stringify(report)), declaration);
}

/** The caller owns retention; a candidate's binding survives even a failed evaluation. */
export async function recordProductReport(outputDirectory, candidate, declaration, observe) {
  assert(/^[a-f0-9]{40}$/u.test(candidate), "candidate must be a Git commit SHA");
  const candidateDirectory = path.join(outputDirectory, candidate);
  await mkdir(candidateDirectory, { recursive: true });
  const lock = path.join(candidateDirectory, "lock");
  await mkdir(lock).catch((error) => {
    if (error.code === "EEXIST") throw new Error("candidate evaluation already locked");
    throw error;
  });
  try {
    const binding = `${JSON.stringify({ candidate, rubricHash: declaration.hash })}\n`;
    const bindingFile = path.join(candidateDirectory, "rubric-binding.json");
    try {
      await writeFile(bindingFile, binding, { flag: "wx" });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      assert.equal(
        await readFile(bindingFile, "utf8"),
        binding,
        "refuse a changed rubric for a recorded candidate",
      );
    }
    const report = buildProductReport(candidate, declaration, await observe());
    const bytes = `${JSON.stringify(report, null, 2)}\n`;
    const reportFile = path.join(candidateDirectory, "report.json");
    try {
      await writeFile(reportFile, bytes, { flag: "wx" });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      assert.equal(
        await readFile(reportFile, "utf8"),
        bytes,
        "candidate report changed: evaluation is not deterministic",
      );
    }
    return report;
  } finally {
    await rm(lock, { recursive: true });
  }
}
