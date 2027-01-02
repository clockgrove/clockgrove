// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 8
// test-claim: The installed skill's first session builds a committed garden and serves the game at the advertised address.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it, onTestFinished } from "vitest";

it("plays the first session printed in the packed skill", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "garden-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    npm_config_cache: process.env.SCAFFOLD_TEST_NPM_CACHE!,
    npm_config_offline: "true",
    XDG_CONFIG_HOME: join(cwd, "config"),
    XDG_STATE_HOME: join(cwd, "state"),
    GIT_CONFIG_GLOBAL: join(cwd, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  delete env.ASSETGROVE_CONFIG;
  const packed = [
    "exec",
    "--offline",
    "--yes",
    "--package",
    process.env.SCAFFOLD_TEST_TARBALL!,
    "--",
  ];
  execFileSync("npm", [...packed, "make-a-world-install", "--harness", "codex"], { cwd, env });
  const guide = await readFile(join(cwd, ".agents/skills/make-a-world/SKILL.md"), "utf8");
  const lines = guide.split("```sh\n")[1]!.split("\n```")[0]!.split("\n");
  const serve = lines.pop();
  expect(serve).toBe("node .clockgrove/replay-world.mjs --serve");
  execFileSync("npm", [...packed, "sh", "-ec", lines.join("\n")], { cwd, env });
  const world = join(cwd, "garden");
  expect(
    execFileSync("git", ["status", "--porcelain"], { cwd: world, env, encoding: "utf8" }),
  ).toBe("");
  expect(
    JSON.parse(await readFile(join(world, ".clockgrove/make-a-world.json"), "utf8")).session,
  ).toBe(1);
  const server = spawn("node", serve!.split(" ").slice(1), {
    cwd: world,
    env,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const closed = once(server, "close");
  try {
    const output = createInterface({ input: server.stdout });
    const url = (await output[Symbol.asyncIterator]().next()).value;
    if (!url) throw new Error("Garden server exited before printing its address");
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/u);
    const page = await fetch(url);
    expect(page.status).toBe(200);
    expect(await page.text()).toBe(await readFile(join(world, "web/index.html"), "utf8"));
  } finally {
    server.kill();
    await closed;
  }
});
