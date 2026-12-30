// test-tier: 1
// test-seconds: 3
// test-claim: A warm grouped check reuses build info and rejects a consumer after a shared type edit.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const cwd = mkdtempSync(path.join(tmpdir(), "check-types-"));
const write = (file, text) => writeFileSync(path.join(cwd, file), text);
const check = () =>
  execFileSync(
    process.execPath,
    [path.resolve("scripts/check-types.mjs"), "--extendedDiagnostics"],
    {
      cwd,
      encoding: "utf8",
      stdio: "pipe",
    },
  );

try {
  symlinkSync(path.resolve("node_modules"), path.join(cwd, "node_modules"), "junction");
  write("pnpm-workspace.yaml", "packages: ['packages/*']");
  for (const dir of ["packages/contracts", "packages/domain"]) {
    mkdirSync(path.join(cwd, dir), { recursive: true });
    write(
      `${dir}/tsconfig.json`,
      '{"compilerOptions":{"types":[],"noEmit":true,"skipLibCheck":true}}',
    );
  }
  write("packages/contracts/index.ts", 'export type Shared = "before";');
  write(
    "packages/domain/test.ts",
    'export const value: import("../contracts/index.js").Shared = "before";',
  );
  check();
  const warm = check();
  assert.match(warm, /BuildInfo read time:/u);
  assert.match(warm, /^Instantiations:\s+0$/mu);

  write("packages/contracts/index.ts", 'export type Shared = "after";');
  assert.throws(check, { stdout: /packages\/domain\/test.ts\(1,14\): error TS2322/u });
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
