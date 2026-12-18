import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../simulator/test/fixtures/winnability.js";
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
    await writeLighthouseGame(
      join(scratch, "game"),
      { win: { kind: "moved", spaceId: "beacon.tower" } },
      "forward",
    );
    const postgres = execFileSync("pg_config", ["--bindir"], options).trim();
    const env = {
      ...options.env,
      XDG_STATE_HOME: scratch,
      PATH: `${postgres}:${process.env.PATH}`,
      // Restrict the launcher and its Node child to the installation and PostgreSQL tools.
      NODE_OPTIONS: `--permission --allow-fs-read="${scratch}" --allow-fs-write="${scratch}" --allow-fs-read="${postgres}" --allow-child-process`,
    };
    async function serve(pack: string, args: string[], visit: (line: string) => Promise<void>) {
      const world = spawn(
        process.execPath,
        ["node_modules/.bin/clockgrove", "world", "dev", "--pack", pack, ...args, "--port", "0"],
        {
          cwd: scratch,
          env: { ...env, XDG_STATE_HOME: join(scratch, `${pack}-state`) },
          timeout: options.timeout,
        },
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
        await visit(value);
      } finally {
        world.kill("SIGTERM");
        await exited;
      }
      expect(world.exitCode, logs).toBe(0);
    }
    const showcase = serve("sample", ["--scenario", "showcase"], async (value) => {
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
    });
    const game = serve("game", [], async (line) => {
      const games = `${JSON.parse(line).origin}/v1/private-games`;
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
      expect(await move("north")).toMatchObject({ turn: 1, outcome: "playing" });
      expect(await move("up")).toMatchObject({
        turn: 2,
        outcome: "won",
        look: { spaceId: "beacon.tower" },
      });
    });
    for (const visit of await Promise.allSettled([showcase, game])) {
      if (visit.status === "rejected") throw visit.reason;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
