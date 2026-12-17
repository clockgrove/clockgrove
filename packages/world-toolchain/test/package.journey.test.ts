import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { writeLighthouseGame } from "../../simulator/test/fixtures/winnability.js";

it("packed toolchain builds the real fixture and standalone web target outside the workspace", async () => {
  const scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "toolchain-consumer-"));
  const root = path.resolve(import.meta.dirname, "../../..");
  const run = (command: string, args: string[]) =>
    execFileSync(command, args, {
      cwd: scratch,
      encoding: "utf8",
      timeout: 30_000,
      env: { ...process.env, NODE_PATH: "" },
    }).trim();
  try {
    const tarball = run(process.execPath, [
      path.join(root, "packages/world-toolchain/release/pack.mjs"),
      scratch,
    ]);
    await writeFile(path.join(scratch, "package.json"), '{"private":true,"type":"module"}\n');
    run("npm", [
      "install",
      "--offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--cache",
      path.join(scratch, "cache"),
      tarball,
    ]);
    const installed = path.join(scratch, "node_modules/@clockgrove/world-toolchain");
    const manifest = JSON.parse(await readFile(path.join(installed, "package.json"), "utf8"));
    expect(manifest.version).toBe("0.4.0");
    expect(manifest.clockgroveProtocolVersion).toBe(1);
    expect(manifest.private).toBeUndefined();
    expect(manifest.dependencies).toBeUndefined();
    const notices = await readFile(path.join(installed, "THIRD_PARTY_NOTICES.txt"), "utf8");
    expect(notices).toContain("yaml");
    expect(notices).toContain("Copyright (c) 2018, Oleg Mazko");
    expect(notices).toContain("PostgreSQL Global Development Group");
    expect(manifest.clockgroveRevision).toMatch(/^[a-f0-9]{40}$/u);
    const executable = path.join(scratch, "node_modules/.bin/clockgrove");
    const cli = (args: string[]) =>
      JSON.parse(
        run(process.execPath, [
          "--permission",
          `--allow-fs-read=${scratch}`,
          `--allow-fs-write=${scratch}`,
          executable,
          ...args,
        ]),
      );
    const brief = path.join(scratch, "world-brief.yaml");
    await copyFile(path.join(root, "worlds/fixture/world-brief.yaml"), brief);
    expect(cli(["brief", "check", "--brief", brief]).result.brief.name).toBe(
      "Fixture lighthouse hall",
    );
    const pack = path.join(scratch, "pack");
    expect(cli(["pack", "from-brief", "--brief", brief, "--out", pack]).status).toBe("ok");
    const artifact = path.join(scratch, "artifact.json");
    expect(cli(["pack", "build", "--pack", pack, "--out", artifact]).status).toBe("ok");
    const game = path.join(scratch, "game");
    await writeLighthouseGame(game, { win: { kind: "moved", spaceId: "beacon.tower" } }, "forward");
    expect(cli(["pack", "winnability", "--pack", game])).toMatchObject({
      command: "pack winnability",
      status: "ok",
      result: {
        walkthrough: [
          { kind: "move", exit: "north" },
          { kind: "move", exit: "up" },
        ],
      },
    });
    const runtime = createRequire(path.join(root, "apps/runtime/package.json"));
    const { Client } = runtime("@modelcontextprotocol/client");
    const { StdioClientTransport } = runtime("@modelcontextprotocol/client/stdio");
    const visitor = new Client({ name: "visitor", version: "1.0.0" });
    try {
      await visitor.connect(
        new StdioClientTransport({
          command: process.execPath,
          cwd: scratch,
          args: [
            "--permission",
            `--allow-fs-read=${scratch}`,
            executable,
            "world",
            "game",
            "--pack",
            game,
          ],
        }),
      );
      const call = async (name: string, args = {}) => {
        const result = await visitor.callTool({ name, arguments: args });
        expect(result.isError ?? false).toBe(false);
        return JSON.parse(result.content[0].text);
      };
      const { gameId } = await call("start_game");
      const move = (exit: string) => call("act", { gameId, action: { kind: "move", exit } });
      await move("north");
      expect(await move("up")).toMatchObject({
        turn: 2,
        outcome: "won",
        look: { spaceId: "beacon.tower" },
      });
    } finally {
      await visitor.close();
    }
    const combined = path.join(scratch, "combined.json");
    expect(
      cli(["world", "check", "--brief", brief, "--pack", pack, "--out", combined]),
    ).toMatchObject({
      command: "world check",
      status: "ok",
      exitCode: 0,
    });
    expect(await readFile(combined)).toEqual(await readFile(artifact));
    for (const out of [brief, path.join(pack, "map.json"), combined]) {
      const before = await readFile(out);
      const preserved = spawnSync(
        process.execPath,
        [
          path.join(installed, "bin/clockgrove.mjs"),
          "world",
          "check",
          "--brief",
          brief,
          "--pack",
          path.join(scratch, "missing-pack"),
          "--out",
          out,
        ],
        { cwd: scratch, encoding: "utf8", env: { ...process.env, NODE_PATH: "" } },
      );
      expect(preserved.status).toBe(2);
      expect(JSON.parse(preserved.stdout)).toMatchObject({
        command: "world check",
        status: "usage",
        refusal: { code: "OUT_EXISTS", path: "--out" },
      });
      expect(await readFile(out)).toEqual(before);
    }
    const invalidBrief = path.join(scratch, "invalid-brief.yaml");
    await writeFile(
      invalidBrief,
      (await readFile(brief, "utf8")).replace("dimension: 2d", "dimension: 4d"),
    );
    const refused = spawnSync(
      process.execPath,
      [
        path.join(installed, "bin/clockgrove.mjs"),
        "world",
        "check",
        "--brief",
        invalidBrief,
        "--pack",
        path.join(scratch, "missing-pack"),
        "--out",
        combined,
      ],
      { cwd: scratch, encoding: "utf8", env: { ...process.env, NODE_PATH: "" } },
    );
    expect(refused.status).toBe(1);
    expect(JSON.parse(refused.stdout)).toMatchObject({
      command: "world check",
      status: "failed",
      refusal: { code: "BRIEF_SCHEMA", path: "view.dimension" },
    });
    expect(await readFile(combined)).toEqual(await readFile(artifact));
    expect(JSON.parse(await readFile(path.join(pack, "map.json"), "utf8")).format).toBe(
      "clockgrove.brief-map/1",
    );
    const sourceArtifact = path.join(pack, "artifact.json");
    await writeFile(sourceArtifact, "source artifact must survive\n");
    const packBefore = await readdir(pack, { recursive: true });
    const sourceNames = ["map.json", "presentation.json", "artifact.json"];
    const sourceBefore = await Promise.all(
      sourceNames.map((name) => readFile(path.join(pack, name))),
    );
    const alias = path.join(scratch, "pack-alias");
    await symlink(pack, alias, "dir");
    const redirected = path.join(scratch, "redirected");
    await mkdir(redirected);
    await symlink(pack, path.join(redirected, "pack"), "dir");
    for (const out of [
      scratch,
      pack,
      path.join(pack, "new-output"),
      path.join(alias, "new-output"),
      redirected,
    ]) {
      expect(() =>
        run(process.execPath, [
          path.join(installed, "bin/web.mjs"),
          "--pack",
          pack,
          "--artifact",
          artifact,
          "--out",
          out,
        ]),
      ).toThrow("Web output must not overlap");
      expect(await readdir(pack, { recursive: true })).toEqual(packBefore);
      expect(await Promise.all(sourceNames.map((name) => readFile(path.join(pack, name))))).toEqual(
        sourceBefore,
      );
    }
    expect(await readdir(redirected)).toEqual(["pack"]);
    const artifactOutput = path.join(scratch, "artifact-output");
    await mkdir(artifactOutput);
    const enclosedArtifact = path.join(artifactOutput, "input.json");
    const artifactBefore = await readFile(artifact);
    await writeFile(enclosedArtifact, artifactBefore);
    expect(() =>
      run(process.execPath, [
        path.join(installed, "bin/web.mjs"),
        "--pack",
        pack,
        "--artifact",
        enclosedArtifact,
        "--out",
        artifactOutput,
      ]),
    ).toThrow("Web output must not overlap");
    expect(await readdir(artifactOutput)).toEqual(["input.json"]);
    expect(await readFile(enclosedArtifact)).toEqual(artifactBefore);
    expect(await readFile(artifact)).toEqual(artifactBefore);
    for (const mode of [[], ["--test"]]) {
      const out = path.join(scratch, mode.length ? "test" : "production");
      run(process.execPath, [
        path.join(installed, "bin/web.mjs"),
        "--pack",
        pack,
        "--artifact",
        artifact,
        "--out",
        out,
        ...mode,
      ]);
      expect(await readFile(path.join(out, "pack/artifact.json"))).toEqual(
        await readFile(artifact),
      );
      expect(await readFile(path.join(out, "index.html"), "utf8")).toContain("app.js");
      // Each variant is its own installed bundle, byte for byte, with the package's notices.
      expect(await readFile(path.join(out, "app.js"))).toEqual(
        await readFile(path.join(installed, "web", mode.length ? "test.js" : "production.js")),
      );
      const javascript = await readFile(path.join(out, "app.js"), "utf8");
      expect(javascript.length).toBeGreaterThan(1000);
      expect(javascript).not.toMatch(/(?:from|import)\s*["']@clockgrove\//u);
      if (mode.length) expect(javascript).toContain("gameTarget");
      expect(await readFile(path.join(out, "THIRD_PARTY_NOTICES.txt"), "utf8")).toBe(notices);
      expect(await readFile(path.join(out, "LICENSE"))).toEqual(
        await readFile(path.join(root, "LICENSE")),
      );
    }
    // Only the test bundle keeps the feedback replay harness; production tree-shakes it out.
    const production = await readFile(path.join(scratch, "production/app.js"), "utf8");
    const harness = await readFile(path.join(scratch, "test/app.js"), "utf8");
    expect(production).not.toBe(harness);
    expect(production).not.toContain("async function replayFeedback(");
    expect(harness).toContain("async function replayFeedback(");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
