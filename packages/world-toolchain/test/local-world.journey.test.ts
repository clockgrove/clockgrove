import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

async function prepareShowcase(sample: string) {
  await cp(resolve(import.meta.dirname, "../../../worlds/fixture/reference"), sample, {
    recursive: true,
  });
  const manifestPath = join(sample, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const path = "policies/visitors.json";
  const policy = JSON.stringify({
    type: "clockgrove.visitor-policy",
    schemaVersion: 1,
    entrySpaceId: "fixture.neighborhood",
    spaces: [
      {
        id: "fixture.neighborhood",
        name: "Neighborhood",
        description: "A stair leads north to the store.",
        exits: [{ name: "north", to: "fixture.zz-household-store" }],
      },
      {
        id: "fixture.zz-household-store",
        name: "Store",
        description: "Climb back up to the neighborhood.",
        exits: [{ name: "up", to: "fixture.neighborhood" }],
      },
    ],
    entities: [],
  });
  await writeFile(join(sample, "resources", path), policy);
  manifest.policies.push({
    id: "fixture.visitors",
    version: 1,
    path,
    sha256: createHash("sha256").update(policy).digest("hex"),
  });
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(
    join(sample, "game.json"),
    JSON.stringify({ win: { kind: "moved", spaceId: "fixture.neighborhood" } }),
  );
}

it("plays the installed local world through the packed client and shuts down cleanly", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "installed-world-"));
  try {
    const options = await installRuntime(scratch, true);
    await prepareShowcase(join(scratch, "sample"));
    const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
    const env = {
      ...options.env,
      XDG_STATE_HOME: scratch,
      PATH: `${postgres}:${process.env.PATH}`,
      // Restrict the launcher and its Node child to the installation and PostgreSQL tools.
      NODE_OPTIONS: `--permission --allow-fs-read="${scratch}" --allow-fs-write="${scratch}" --allow-fs-read="${postgres}" --allow-child-process`,
    };
    // A named seed makes the CLI compute the projection hash for the extended pack.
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
        "--seed",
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
      const game = (async () => {
        const games = `${ready.origin}/v1/private-games`;
        const start = await fetch(games, { method: "POST" });
        expect(start.status).toBe(200);
        const { answer, token } = JSON.parse(await start.text());
        expect(answer.turn).toBe(0);
        const move = async (exit: string) => {
          const response = await fetch(`${games}/${answer.gameId}/act`, {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ kind: "move", exit }),
          });
          expect(response.status).toBe(200);
          return JSON.parse(await response.text());
        };
        expect(await move("north")).toMatchObject({
          turn: 1,
          outcome: "playing",
          look: { name: "Store" },
        });
        expect(await move("up")).toMatchObject({
          turn: 2,
          outcome: "won",
          look: { name: "Neighborhood" },
        });
      })();
      const showcase = Promise.resolve().then(() => {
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
            speech: {
              speakerId: "fixture.keeper",
              text: "Chitters aloud (scripted fixture line).",
            },
            attribution: { principalId: "principal-player" },
          },
        });
      });
      for (const visit of await Promise.allSettled([showcase, game])) {
        if (visit.status === "rejected") throw visit.reason;
      }
    } finally {
      world.kill("SIGTERM");
      await exited;
    }
    expect(world.exitCode, logs).toBe(0);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
