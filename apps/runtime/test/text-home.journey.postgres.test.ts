// test-tier: 1
// test-seconds: 23.44
// test-claim: The plain-text Home command returns the player-authorized directory and current world
//   status through dev:world, and handles a real read refusal without leaking partial results.
// test-reason: Real-stack product text-parity journey provisions PostgreSQL and the production
//   Worker through dev:world.

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it, onTestFinished } from "vitest";
import { runTextClient } from "../../../packages/client/text/text-client.js";

it("reads Home directory and status as a player against dev:world and continues after a refusal", async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), "text-home-"));
  const child = spawn(process.execPath, ["scripts/dev-world.mjs", "--port", "0"], {
    cwd: fileURLToPath(new URL("../../../", import.meta.url)),
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, TMPDIR: temporary },
  });
  onTestFinished(() => cleanup());
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const exited = once(child, "exit");
  let cleanupRun: Promise<void> | undefined;
  const cleanup = () =>
    (cleanupRun ??= (async () => {
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        const [code] = await exited;
        expect(code, stderr).toBe(0);
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    })());
  try {
    const line = await Promise.race([
      once(createInterface({ input: child.stdout }), "line").then(([first]) => first as string),
      exited.then(() => {
        throw new Error(`dev:world exited before ready\n${stderr}`);
      }),
    ]);
    const { origin, scope, player } = JSON.parse(line);
    const printed: string[] = [];
    let remainingValidReads = Infinity;
    const input = async function* () {
      yield "home";
      // The directory succeeds; the real HTTP status read refuses the malformed credential.
      remainingValidReads = 1;
      yield "home";
      remainingValidReads = Infinity;
      yield "home extra";
      yield "home";
      yield "help";
      yield "quit";
    };
    const client = await runTextClient({
      origin,
      scope,
      input: input(),
      credential: async () =>
        remainingValidReads-- > 0 ? player.credential : "invalid-credential",
      output: { write: (text) => printed.push(text) },
    });
    try {
      await client.done;
    } finally {
      await client.stop();
    }
    const homes = printed.filter((text) => text.startsWith("Home directory: "));
    expect(homes).toHaveLength(2);
    expect(homes[1]).toBe(homes[0]);
    const [directoryLine, statusLine] = homes[0]!.trimEnd().split("\n");
    expect(JSON.parse(directoryLine!.slice("Home directory: ".length))).toEqual({
      version: 1,
      entries: ["fixture.neighborhood", "fixture.zz-household-store"].map((spaceId) => ({
        ...scope,
        spaceId,
        worldLabel: scope.worldId,
        spaceLabel: spaceId,
      })),
    });
    expect(JSON.parse(statusLine!.slice("Home status: ".length))).toEqual({
      version: 1,
      ...scope,
      privacyClass: "public_scene",
      revision: "0",
      feed: [],
      clock: {
        simulationTime: "8640000000",
        runState: "paused",
        speed: 1,
        dayLengthMs: "86400000",
        day: "101",
        timeOfDayMs: "0",
      },
    });
    const commands = printed.filter((text) =>
      /^(Home directory: |home refused: |usage: home|Commands:)/u.test(text),
    );
    expect(commands.slice(0, 4)).toEqual([
      homes[0],
      "home refused: malformed-token\n",
      "usage: home\n",
      homes[1],
    ]);
    expect(printed.at(-1)).toContain(
      "home                                 read the world directory",
    );
    expect(printed.join("")).not.toContain(player.credential);
    expect(printed.join("")).not.toContain("invalid-credential");
  } finally {
    await cleanup();
  }
});
