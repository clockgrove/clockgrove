import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { installRuntime } from "./installed-runtime.js";

// Run under Node in the installed project so Vitest cannot resolve the workspace SDK.
const play = `
  import { readFileSync } from "node:fs";
  import { SceneProjectionClient, sceneSocket, WorldClient } from "@clockgrove/client";
  const { origin, scope, player } = JSON.parse(readFileSync(0, "utf8"));
  const credential = async () => player.credential;
  const first = Promise.withResolvers();
  const client = new SceneProjectionClient(scope,
    () => sceneSocket(scope, credential, origin),
    (status, scene) => {
      if (status === "ready") first.resolve(scene.spaceId);
      if (status === "unavailable") first.reject(new Error(status));
    });
  try {
    await client.connect();
    const spaceId = await first.promise;
    const receipt = await new WorldClient(origin).say({ scope, credential }, "fixture.keeper", "Good morning");
    console.log(JSON.stringify({ spaceId, receipt }));
  } finally {
    client.disconnect();
  }
`;

it("plays the installed local world through the packed client and shuts down cleanly", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "installed-world-"));
  try {
    const options = await installRuntime(scratch, true);
    await cp(
      resolve(import.meta.dirname, "../../../worlds/fixture/reference"),
      join(scratch, "sample"),
      {
        recursive: true,
      },
    );
    const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
    const env = {
      ...options.env,
      PATH: `${postgres}:${process.env.PATH}`,
      // Restrict the launcher and its Node child to the installation and PostgreSQL tools.
      NODE_OPTIONS: `--permission --allow-fs-read="${scratch}" --allow-fs-write="${scratch}" --allow-fs-read="${postgres}" --allow-child-process`,
    };
    const world = spawn(
      process.execPath,
      [
        "node_modules/.bin/clockgrove",
        "world",
        "dev",
        "--pack",
        "sample",
        "--scenario",
        "showcase",
        "--port",
        "0",
      ],
      { cwd: scratch, env, timeout: options.timeout },
    );
    const exited = once(world, "close");
    let logs = "";
    world.stderr.setEncoding("utf8").on("data", (text) => {
      logs += text;
    });
    try {
      const lines = createInterface({ input: world.stdout });
      const { value } = await lines[Symbol.asyncIterator]().next();
      if (!value) throw new Error(`World exited before ready: ${logs}`);
      const ready = JSON.parse(value);
      expect(ready.event).toBe("clockgrove.world.ready");
      expect(ready.pack.id).toBe("clockgrove.fixture-hall");
      expect(ready.scenario).toBe("showcase");
      expect(ready.author).toBeUndefined();
      expect(ready.guide).toBeUndefined();
      expect(ready.investigator).toBeUndefined();
      const result = execFileSync(process.execPath, ["--input-type=module", "-e", play], {
        ...options,
        env,
        input: value,
      });
      expect(JSON.parse(result)).toMatchObject({
        spaceId: "fixture.neighborhood",
        receipt: {
          type: "public_say",
          speech: { speakerId: "fixture.keeper", text: "Chitters aloud (scripted fixture line)." },
          attribution: { principalId: "principal-player" },
        },
      });
    } finally {
      world.kill("SIGTERM");
      await exited;
    }
    expect(world.exitCode, logs).toBe(0);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
