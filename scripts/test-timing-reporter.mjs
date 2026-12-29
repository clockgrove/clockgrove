import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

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
    this.record(module);
    this.save();
  }
  record(module) {
    this.projectFiles(module.project).set(module.moduleId, {
      file: path.relative(root, module.moduleId).replaceAll("\\", "/"),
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
