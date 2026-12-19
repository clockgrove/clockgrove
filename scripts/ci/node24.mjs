import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { copyWrangler } from "../../packages/world-toolchain/test/installed-runtime.ts";

assert.equal(process.versions.node.split(".")[0], "24");
const root = resolve(import.meta.dirname, "../..");
execFileSync(
  process.execPath,
  ["node_modules/vitest/vitest.mjs", "run", "--config", "vitest.config.ts"],
  {
    cwd: join(root, "packages/client"),
    stdio: "inherit",
  },
);

const scratch = await mkdtemp(join(tmpdir(), "node24-"));
try {
  assert.ok(!(await realpath(scratch)).startsWith((await realpath(root)) + sep));
  const pack = (name, ...args) =>
    execFileSync(
      process.execPath,
      [join(root, "packages", name, "release/pack.mjs"), scratch, ...args],
      {
        encoding: "utf8",
      },
    ).trim();
  const toolchain = pack("world-toolchain");
  const starter = pack("create-clockgrove", toolchain);
  const cwd = join(scratch, "consumer");
  await mkdir(cwd);
  const postgres = execFileSync("pg_config", ["--bindir"], { encoding: "utf8" }).trim();
  const env = {
    ...process.env,
    NODE_PATH: "",
    PATH: postgres + delimiter + process.env.PATH,
    TMPDIR: scratch,
    XDG_STATE_HOME: scratch,
    VERCEL_AI_GATEWAY_API_KEY: "",
    npm_config_offline: "true",
    npm_config_cache: join(scratch, "cache"),
  };
  execFileSync(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", toolchain, starter],
    {
      cwd,
      env,
      stdio: "inherit",
    },
  );
  await copyWrangler(cwd);
  const bin = join(cwd, "node_modules/.bin");
  execFileSync(
    join(bin, "create-clockgrove"),
    [
      "--brief",
      join(root, "packages/create-clockgrove/plugin/skills/make-a-world/references/brief.yaml"),
      "--dir",
      "world",
      "--author",
      "CI",
    ],
    { cwd, env, stdio: "inherit" },
  );
  const cli = join(bin, "clockgrove");
  const world = join(cwd, "world");
  const checked = execFileSync(
    cli,
    ["world", "check", "--brief", "world-brief.yaml", "--pack", "pack", "--out", "checked.json"],
    { cwd: world, env, encoding: "utf8" },
  );
  assert.equal(JSON.parse(checked).status, "ok");
  // Match the installed-runtime journey's deadline. The ready line carries private credentials.
  const child = spawn(cli, ["world", "dev", "--pack", "pack", "--port", "0"], {
    cwd: world,
    env,
    timeout: 30_000,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exited = once(child, "close");
  try {
    const lines = createInterface({ input: child.stdout });
    const { value } = await lines[Symbol.asyncIterator]().next();
    assert.ok(value, "World exited before ready");
    assert.equal(JSON.parse(value).event, "clockgrove.world.ready");
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
  assert.equal(child.exitCode, 0);
  console.log("Node 24 installed world checked, started and stopped.");
} finally {
  await rm(scratch, { recursive: true, force: true });
}
