import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { decodeCanonicalBytes } from "../../simulator/src/canonical-decode.js";
import {
  SOUND,
  writeAuthoredLighthouse,
} from "../../simulator/test/fixtures/authored-lighthouse.js";
import { writePrivateLighthouse } from "../../simulator/test/fixtures/private-lighthouse.js";
import { installToolchain } from "./installed-runtime.js";

it("shows command usage for rejected create, publish and media options", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "author-options-"));
  try {
    await installToolchain(cwd);
    const create = path.resolve(import.meta.dirname, "../../create-clockgrove/src/cli.mjs");
    const cli = path.join(cwd, "node_modules/.bin/clockgrove");
    for (const [bin, args, usage] of [
      [create, ["--repo", "x"], "create-clockgrove --brief <file>"],
      [create, ["publish", "--repo", "x"], "create-clockgrove publish --github <owner>/<name>"],
      [cli, ["media", "draw", "Gallery", "--repo"], "clockgrove media draw|sound PLACE"],
      [cli, ["media", "scenes", "--repo"], "clockgrove media scenes --limit-microusd N"],
    ] as const) {
      const result = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Unknown option '--repo'");
      expect.soft(result.stderr).toContain(`Usage: ${usage}`);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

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
    await installToolchain(scratch);
    const installed = path.join(scratch, "node_modules/clockgrove");
    const manifest = JSON.parse(await readFile(path.join(installed, "package.json"), "utf8"));
    expect(manifest.name).toBe("clockgrove");
    expect(Object.keys(manifest.bin).sort()).toEqual(["clockgrove", "clockgrove-web"]);
    // The release run sets the published version; the archive under test carries the source one.
    expect(manifest.version).toBe(
      JSON.parse(await readFile(path.join(root, "packages/world-toolchain/package.json"), "utf8"))
        .version,
    );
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
    await writePrivateLighthouse(game, "tower");
    expect(cli(["pack", "winnability", "--pack", game, "--game", "climb"])).toMatchObject({
      command: "pack winnability",
      status: "ok",
      result: {
        walkthrough: [
          { player: 1, kind: "move", exit: "north" },
          { player: 1, kind: "move", exit: "up" },
        ],
      },
    });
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
    // Issue 2227: a published page tells nothing of what a thing with a carried file holds.
    const authored = path.join(scratch, "authored");
    const tide = { kind: "recording", transcript: "Low at nine.", assetId: "asset.tide" };
    const media = { "beacon.larder": { ...tide, file: "ebb.m4a" } };
    await writeAuthoredLighthouse(authored, media, { "ebb.m4a": SOUND });
    for (const name of ["map.json", "presentation.json"])
      await writeFile(path.join(authored, name), "{}");
    const full = path.join(scratch, "authored.json");
    const built = cli(["pack", "build", "--pack", authored, "--out", full]).result;
    const publish = (builder: string, name: string) => {
      const out = path.join(scratch, name);
      run(process.execPath, [
        ...[builder, "--pack", authored, "--artifact", full],
        ...["--out", out],
      ]);
      return out;
    };
    const web = path.join(installed, "bin/web.mjs");
    const template = path.join(root, "templates/game-target/scripts/build.mjs");
    const told = async (file: string) => {
      const decoded = decodeCanonicalBytes(await readFile(file));
      const { source } = (decoded as unknown as { value: { source: { resources: object } } }).value;
      return Object.values(source.resources)
        .map((bytes) => Buffer.from(bytes, "base64").toString())
        .join();
    };
    const secrets = ["Low at nine.", "asset.tide", "ebb.m4a"];
    for (const secret of secrets) expect(await told(full)).toContain(secret);
    for (const out of [publish(web, "authored-web"), publish(template, "authored-page")]) {
      const copy = path.join(out, "pack/artifact.json");
      for (const secret of secrets) expect(await told(copy)).not.toContain(secret);
      expect(await told(copy)).toContain('"withheld":true');
      // It is still accepted as a copy of its pack.
      const tested = cli(["pack", "test", "--artifact", copy]);
      expect(tested).toMatchObject({ status: "ok", result: { artifact: built.artifact } });
    }
    await writeFile(path.join(authored, "presentation.json"), '{"cue":"Low at nine."}');
    expect(() => publish(web, "told")).toThrow(/beacon\.larder.*words/u);
    const cue = '{"cues":{"play":{"soundCueId":"recordings/asset.tide"}}}';
    await writeFile(path.join(authored, "presentation.json"), cue);
    expect(() => publish(web, "told")).toThrow(/beacon\.larder.*asset id/u);
    // Neither publisher serves the directory the source pack is in.
    await writeFile(path.join(authored, "presentation.json"), "{}");
    const served = path.join(scratch, "served");
    await cp(authored, path.join(served, "pack"), { recursive: true });
    const args = ["--pack", path.join(served, "pack"), "--artifact", full, "--out", served];
    for (const builder of [web, template])
      expect(() => run(process.execPath, [builder, ...args])).toThrow("must not overlap");
    expect(await readdir(served)).toEqual(["pack"]);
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
