import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { type WorldAccess, WorldClient } from "../../../packages/client/src/index.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
export const KEEPER = "fixture.keeper";

/**
 * Starts `pnpm dev:world --scenario <name>` as a client would, runs `use` with the owner's access
 * once the ready line arrives, and stops the world.
 */
export async function withScenario<T>(
  scenario: string,
  use: (world: WorldClient, owner: WorldAccess, ready: Record<string, unknown>) => Promise<T>,
  aliasReference = false,
  workerScript?: string,
): Promise<T> {
  const temporary = await mkdtemp(path.join(tmpdir(), `dev-world-${scenario}-`));
  const alias = path.join(temporary, "reference");
  if (aliasReference) await symlink(path.join(root, "worlds/fixture/reference"), alias, "dir");
  const child = spawn(
    process.execPath,
    [
      "scripts/dev-world.mjs",
      "--port",
      "0",
      "--seed",
      "scenario-tests",
      "--scenario",
      scenario,
      ...(aliasReference ? ["--pack", alias] : []),
    ],
    {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, TMPDIR: temporary, CLOCKGROVE_TEST_LOCAL_WORKER: workerScript },
    },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const exited = once(child, "exit");
  try {
    const line = await Promise.race([
      once(createInterface({ input: child.stdout }), "line").then(([first]) => first as string),
      exited.then(() => {
        throw new Error(`dev:world exited before it was ready\n${stderr}`);
      }),
    ]);
    const ready = JSON.parse(line);
    const owner = { credential: async () => ready.owner.credential, scope: ready.scope };
    return await use(new WorldClient(ready.origin), owner, ready);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    const [code] = await exited;
    expect(code, stderr).toBe(0);
    await rm(temporary, { recursive: true, force: true });
  }
}

/** The answer's body, which must be a 200. */
export async function read(
  world: WorldClient,
  access: WorldAccess,
  endpoint: string,
  body: object,
) {
  const nested = endpoint.startsWith("/v1/runtime/activations/");
  const answer = await world.interact(access, endpoint as `/v1/runtime/${string}`, body, nested);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body as any;
}
