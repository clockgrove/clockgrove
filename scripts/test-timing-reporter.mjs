import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

import { maxima, printWork } from "./database-work.mjs";

const root = path.resolve(import.meta.dirname, "..");
export default class TestTimingReporter {
  timingReporter = true;
  files = new Map();
  complete = false;
  projectFiles(project) {
    if (!this.files.has(project)) this.files.set(project, new Map());
    return this.files.get(project);
  }
  observations() {
    return [...this.files.values()].flatMap((files) => [...files.values()]);
  }
  onTestRunStart(specifications) {
    this.files.clear();
    this.complete = false;
    if (!process.env.CLOCKGROVE_TEST_TIMINGS_DIR || process.env.CLOCKGROVE_TEST_WORK_ONLY) return;
    mkdirSync(process.env.CLOCKGROVE_TEST_TIMINGS_DIR, { recursive: true });
    this.output = path.join(process.env.CLOCKGROVE_TEST_TIMINGS_DIR, `run-${randomUUID()}.json`);
    for (const specification of specifications)
      this.projectFiles(specification.project).set(specification.moduleId, {
        file: path.relative(root, specification.moduleId).replaceAll("\\", "/"),
        seconds: 0,
        result: "pending",
      });
    this.save();
  }
  onTestModuleEnd(module) {
    if (this.output) {
      this.record(module);
      this.save();
    }
  }
  record(module) {
    const work = [module, ...module.children.allSuites(), ...module.children.allTests()].flatMap(
      (task) =>
        (task.meta().databaseWork ?? []).map((row) => ({
          ...row,
          test:
            task === module
              ? "setup"
              : task.type === "suite"
                ? task.fullName + " > setup"
                : task.fullName,
        })),
    );
    this.projectFiles(module.project).set(module.moduleId, {
      file: path.relative(root, module.moduleId).replaceAll("\\", "/"),
      ...(work.length && { work }),
      seconds: module.diagnostic().duration / 1000,
      result: module.state(),
      ...(module.state() === "failed" && {
        failures: [...module.children.allTests("failed")].map((test) => test.fullName),
      }),
    });
  }
  onTestRunEnd(modules, errors, reason) {
    for (const module of modules) this.record(module);
    this.complete =
      reason !== "interrupted" &&
      !this.observations().some(({ result }) => result === "pending" || result === "queued");
    this.errors = errors.length;
    const work = maxima(
      this.observations().flatMap(({ file, work }) =>
        (work ?? []).map((row) => ({ ...row, file })),
      ),
    );
    printWork(work);
    // Native child durations are already in the parent. Join only their work at assembly.
    const directory = process.env.CLOCKGROVE_TEST_TIMINGS_DIR;
    if (directory && process.env.CLOCKGROVE_TEST_WORK_ONLY)
      writeFileSync(path.join(directory, `work-${randomUUID()}.json`), JSON.stringify(work));
    this.save();
  }
  save() {
    if (this.output) {
      const temporary = `${this.output}.partial`;
      writeFileSync(
        temporary,
        JSON.stringify({
          files: this.observations(),
          complete: this.complete,
          errors: this.errors ?? 0,
        }),
      );
      renameSync(temporary, this.output);
    }
  }
}
