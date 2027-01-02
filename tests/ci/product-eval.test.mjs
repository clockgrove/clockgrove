import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import {
  buildProductReport,
  readProductRubric,
  recordProductReport,
  validateProductReport,
} from "../../scripts/product-eval/report.mjs";

// Synthetic report-contract inputs only; this test makes no runtime journey claim.
const observations = () => ({
  disclosures: [{ mode: "cognitive", label: "Actor's subjective communication" }],
  whyAvailability: [{ actionId: "fixture-action", available: false }],
  summaryCitations: { items: 2, citedItems: 1, citations: 1 },
  textJourneys: [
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
  ].map((journey) => ({
    journey,
    completed: false,
  })),
  actionDiversity: { actions: 4, distinctActions: 2 },
  modelFreeLegibility: {
    modelCalls: 0,
    sceneRendered: true,
    statusRendered: false,
    actionsRendered: false,
  },
});

it("records deterministic threshold-free evidence for each predeclared product rubric item and rejects malformed reports", async () => {
  const declaration = await readProductRubric();
  const bytes = await readFile(new URL("../evals/product/rubric.json", import.meta.url));
  expect(declaration.hash).toBe(createHash("sha256").update(bytes).digest("hex"));
  const report = buildProductReport("a".repeat(40), declaration, observations());
  expect(report.items.map(({ id, kind }) => `${id}:${kind}`)).toEqual([
    "r01:human-only",
    "r02:human-only",
    "r03:engine",
    "r04:engine",
    "r05:human-only",
    "r06:human-only",
    "r07:engine",
    "r08:human-only",
    "r09:human-only",
    "r10:human-only",
    "r11:human-only",
    "r12:engine",
    "r13:engine",
  ]);
  expect(report.items[6].measures).toEqual({
    summaryCitations: { items: 2, citedItems: 1, citations: 1 },
  });
  expect(report.items[3].measures.whyAvailability[0].available).toBe(false);
  expect(report.items[11].measures.textJourneys.every(({ completed }) => !completed)).toBe(true);
  expect(report).toEqual(buildProductReport("a".repeat(40), declaration, observations()));
  expect(report.humanAssessment).toBe("pending");
  for (const change of [
    (value) => {
      value.provider = "live";
    },
    (value) => {
      value.recording = "forbidden";
    },
    (value) => {
      value.items.pop();
    },
    (value) => {
      value.items[3].measures.whyAvailability.push({ actionId: "fixture-action", available: true });
    },
    (value) => {
      value.items[6].measures.summaryCitations.citedItems = 3;
    },
    (value) => {
      value.items[11].measures.textJourneys.pop();
    },
    (value) => {
      value.items[12].measures.modelFreeLegibility.modelCalls = 1;
    },
  ]) {
    const malformed = structuredClone(report);
    change(malformed);
    expect(() => validateProductReport(malformed, declaration)).toThrow();
  }
});

it("locks candidate records before observation and refuses changed rubric bytes or changed results", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "product-report-"));
  try {
    const declaration = await readProductRubric();
    const candidate = "b".repeat(40);
    const record = (rubric = declaration, observe = async () => observations()) =>
      recordProductReport(directory, candidate, rubric, observe);
    const first = await record();
    expect(await record()).toEqual(first);
    expect(JSON.parse(await readFile(path.join(directory, candidate, "report.json")))).toEqual(
      first,
    );
    const alternate = path.join(directory, "rubric.json");
    await writeFile(alternate, `${JSON.stringify(declaration.rubric)}\n`);
    const changed = await readProductRubric(alternate);
    let called = false;
    await expect(
      record(changed, async () => {
        called = true;
        return observations();
      }),
    ).rejects.toThrow("changed rubric");
    expect(called).toBe(false);
    await expect(
      record(declaration, async () => ({
        ...observations(),
        actionDiversity: { actions: 3, distinctActions: 2 },
      })),
    ).rejects.toThrow("not deterministic");
    let release;
    let started;
    const ready = new Promise((resolve) => {
      started = resolve;
    });
    const holding = record(declaration, async () => {
      started();
      await new Promise((resolve) => {
        release = resolve;
      });
      return observations();
    });
    await ready;
    try {
      await expect(record()).rejects.toThrow("already locked");
    } finally {
      release();
      await holding;
    }
    expect(await record()).toEqual(first);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("keeps recorded evidence bound to hashed rubric bytes during observer mutation", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "product-report-mutation-"));
  try {
    const declaration = await readProductRubric();
    const candidate = "c".repeat(40);
    const report = await recordProductReport(directory, candidate, declaration, async () => {
      await Promise.resolve();
      const disclosures = declaration.rubric.items[2].measures;
      Reflect.set(declaration.rubric.items[2], "measures", declaration.rubric.items[3].measures);
      Reflect.set(declaration.rubric.items[3], "measures", disclosures);
      Reflect.set(declaration.rubric.items[2].measures, "0", "whyAvailability");
      Reflect.set(declaration.rubric.items, "0", declaration.rubric.items[2]);
      Reflect.set(declaration.rubric, "items", []);
      Reflect.set(declaration, "hash", "0".repeat(64));
      Reflect.set(declaration, "rubric", { items: [] });
      return observations();
    });
    const fresh = await readProductRubric();
    expect(report.rubricHash).toBe(fresh.hash);
    expect(report.items[2].measures).toEqual({ disclosures: observations().disclosures });
    expect(report.items[3].measures).toEqual({ whyAvailability: observations().whyAvailability });
    const stored = JSON.parse(await readFile(path.join(directory, candidate, "report.json")));
    expect(validateProductReport(stored, fresh)).toEqual(report);
    expect(
      JSON.parse(await readFile(path.join(directory, candidate, "rubric-binding.json"))),
    ).toEqual({
      candidate,
      rubricHash: fresh.hash,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("refuses a dirty declaration before the CLI binds its first result", async () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const cwd = await mkdtemp(path.join(tmpdir(), "product-candidate-"));
  try {
    const gitDir = execFileSync("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    await symlink(path.join(root, "node_modules"), path.join(cwd, "node_modules"), "junction");
    for (const file of [
      "scripts/eval-product.mjs",
      "scripts/product-eval/report.mjs",
      "tests/evals/product/report.schema.json",
    ]) {
      await mkdir(path.dirname(path.join(cwd, file)), { recursive: true });
      await copyFile(path.join(root, file), path.join(cwd, file));
    }
    const rubric = "tests/evals/product/rubric.json";
    await writeFile(path.join(cwd, rubric), `${await readFile(path.join(root, rubric), "utf8")}\n`);
    const result = spawnSync(process.execPath, ["scripts/eval-product.mjs"], {
      cwd,
      env: { ...process.env, GIT_DIR: gitDir, GIT_WORK_TREE: cwd },
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("rubric differs from the candidate commit");
    await expect(access(path.join(cwd, ".qualification/product"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
