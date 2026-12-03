import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { localWorldSource } from "../local/world.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));

/** Resolves with the output once `pattern` appears in it; rejects if the process exits first. */
function waitFor(
  output: () => string,
  child: ReturnType<typeof spawn>,
  pattern: RegExp,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (pattern.test(output())) {
        child.stdout?.off("data", check);
        child.off("exit", exited);
        resolve(output());
      }
    };
    const exited = (code: number | null) => reject(new Error(`exited ${code}\n${output()}`));
    child.stdout?.on("data", check);
    child.on("exit", exited);
    check();
  });
}

/** The processes whose command line names `directory`. */
async function processesNaming(directory: string): Promise<string[]> {
  const named: string[] = [];
  for (const pid of (await readdir("/proc")).filter((name) => /^\d+$/u.test(name))) {
    const commandLine = await readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "");
    if (commandLine.includes(directory)) named.push(commandLine.replaceAll("\0", " "));
  }
  return named;
}

// `pnpm dev:world` serves the fixture world over the protocol alone: its one stdout line names the
// endpoint and credentials, the plain-text client connects with the player's and says something,
// and SIGTERM exits 0 with nothing left in its temporary directory and no process of its own.
it("runs pnpm dev:world for the plain-text client and leaves nothing behind", async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), "dev-world-run-"));
  const world = spawn(process.execPath, ["scripts/dev-world.mjs", "--port", "0"], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, TMPDIR: temporary },
  });
  let stdout = "";
  let stderr = "";
  world.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  world.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const exited = new Promise<number | null>((resolve) => world.on("exit", resolve));
  try {
    await waitFor(() => stdout, world, /\n/u).catch((error) => {
      throw new Error(`${error.message}\n${stderr}`);
    });
    const ready = JSON.parse(stdout);
    const { origin, scope, owner, player } = ready;
    expect(ready).toEqual({
      event: "clockgrove.world.ready",
      version: 1,
      origin: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+$/u),
      scene: `${origin.replace("http:", "ws:")}/v1/projection`,
      scope: {
        tenantId: expect.any(String),
        worldId: expect.any(String),
        timelineId: expect.any(String),
        spaceId: "fixture.neighborhood",
      },
      spaces: ["fixture.neighborhood", "fixture.zz-household-store"],
      pack: { id: "clockgrove.fixture-hall", version: "1.6.0" },
      seed: null,
      owner: { principalId: "principal-runtime", credential: expect.any(String) },
      player: { principalId: "principal-player", credential: expect.any(String) },
    });
    expect(owner.credential).not.toBe(player.credential);

    const client = spawn(
      process.execPath,
      [
        "packages/client/bin/clockgrove-text.mjs",
        "--origin",
        origin,
        "--tenant",
        scope.tenantId,
        "--world",
        scope.worldId,
        "--timeline",
        scope.timelineId,
        "--space",
        scope.spaceId,
      ],
      {
        cwd: root,
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, CLOCKGROVE_CREDENTIAL: player.credential },
      },
    );
    let printed = "";
    client.stdout.setEncoding("utf8").on("data", (chunk: string) => (printed += chunk));
    client.stderr.setEncoding("utf8").on("data", (chunk: string) => (printed += chunk));
    const clientExited = new Promise<number | null>((resolve) => client.on("exit", resolve));
    await waitFor(() => printed, client, /Scene fixture\.neighborhood, revision \d+/u);
    expect(printed).toContain("  fixture.keeper [cognitive] at 15000,8000");
    client.stdin.write("say fixture.keeper Good morning\n");
    await waitFor(() => printed, client, /fixture\.keeper said .* by principal-player\)/u);
    client.stdin.end("quit\n");
    expect(await clientExited).toBe(0);
    expect(printed).not.toContain(player.credential);
  } finally {
    if (world.exitCode === null) world.kill("SIGTERM");
  }
  expect(await exited, stderr).toBe(0);
  expect(stdout.split("\n")).toHaveLength(2);
  expect([await readdir(temporary), await processesNaming(temporary)]).toEqual([[], []]);
  await rm(temporary, { recursive: true });
}, 60_000);

// The same pack and seed seed the same world; another seed another; no seed the pack's own.
it("seeds the same world for the same seed", async () => {
  const pack = path.join(root, "worlds/fixture/reference");
  const projections = [];
  for (const seed of [undefined, "client-test", "client-test", "another"])
    projections.push(
      ((await localWorldSource(pack, seed)).manifest as { expectedSeedProjectionHash: string })
        .expectedSeedProjectionHash,
    );
  const [declared, first, again, other] = projections;
  expect(declared).toBe("fc11ef5c3afe9c240c8f488515e966bb9e65c4140fba855705cb621d6e5e7158");
  expect(again).toBe(first);
  expect(new Set([declared, first, other]).size).toBe(3);
}, 30_000);

// `node scripts/capture-world.mjs --help` prints its usage and exits 0.
it("prints capture-world's usage", () => {
  const help = spawnSync(process.execPath, ["scripts/capture-world.mjs", "--help"], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  expect([help.status, help.stdout], help.stderr).toEqual([0, expect.stringContaining("Usage:")]);
}, 30_000);
