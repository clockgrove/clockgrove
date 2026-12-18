import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("world-local session CLI persists triggered offers, one reminder and actual use across sessions", async () => {
  const world = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "skill-world-"));
  const helper = path.resolve(
    import.meta.dirname,
    "../plugin/skills/make-a-world/scripts/session.mjs",
  );
  const run = (...args: string[]) =>
    execFileSync(process.execPath, [helper, ...args], { cwd: world, encoding: "utf8" });
  const file = path.join(world, ".clockgrove/make-a-world.json");
  const state = async () => JSON.parse(await readFile(file, "utf8"));
  const unchangedFailure = async (...args: string[]) => {
    const before = await readFile(file, "utf8");
    expect(() => run(...args)).toThrow();
    expect(await readFile(file, "utf8")).toBe(before);
  };
  try {
    const brief = path.resolve(
      import.meta.dirname,
      "../plugin/skills/make-a-world/references/brief.yaml",
    );
    const project = path.join(world, "skill-install");
    execFileSync(
      "npm",
      [
        "exec",
        "--offline",
        "--yes",
        "--package",
        process.env.SCAFFOLD_TEST_TARBALL!,
        "--",
        "create-clockgrove",
        "install-skill",
        "--harness",
        "codex",
        "--directory",
        project,
      ],
      {
        cwd: world,
        env: { ...process.env, npm_config_cache: process.env.SCAFFOLD_TEST_NPM_CACHE! },
      },
    );
    const tools = JSON.parse(
      await readFile(
        path.join(project, ".agents/skills/make-a-world/references/installed-tools.json"),
        "utf8",
      ),
    );
    const checked = JSON.parse(
      execFileSync(tools.clockgrove[0], ["brief", "check", "--brief", brief], {
        cwd: world,
        encoding: "utf8",
      }),
    );
    await rm(project, { recursive: true });
    expect(checked.result.brief.name).toBe("Lantern garden");
    expect(checked.result.brief.quest).toEqual([
      { when: "The gardener needs shelter.", wakes: ["gardener"], cues: ["lantern"] },
    ]);
    execFileSync("git", ["init", "--initial-branch=main", world]);
    const pictureWorld = path.join(world, "picture-create");
    execFileSync("git", ["init", "--initial-branch=main", pictureWorld]);
    const pictureRun = (...args: string[]) =>
      execFileSync(process.execPath, [helper, ...args], { cwd: pictureWorld, encoding: "utf8" });
    pictureRun("start");
    pictureRun("use", "pictures");
    const pictureFile = path.join(pictureWorld, ".clockgrove/make-a-world.json");
    const pictureRecord = await readFile(pictureFile, "utf8");
    expect(JSON.parse(pictureRecord).offers.pictures).toEqual({
      presentations: 0,
      used: true,
      lastSession: null,
    });
    expect(() => pictureRun("offer", "pictures", "look-refinement")).toThrow();
    expect(await readFile(pictureFile, "utf8")).toBe(pictureRecord);
    expect(JSON.parse(pictureRun("offer-trigger", "placeholder-art"))).toEqual({
      id: "art",
      trigger: "placeholder-art",
      presentation: 1,
    });
    const offeredArt = JSON.parse(await readFile(pictureFile, "utf8"));
    expect(offeredArt.offers.art).toEqual({ presentations: 1, used: false, lastSession: 1 });
    expect(offeredArt.offers.github).toEqual({ presentations: 0, used: false, lastSession: null });
    expect(offeredArt.offeredThisReply).toBe("art");
    await rm(pictureWorld, { recursive: true, force: true });
    run("start");
    expect(await state()).toEqual({
      format: "make-a-world/1",
      session: 1,
      reply: 1,
      offeredThisReply: null,
      offers: {
        notes: { presentations: 0, used: false, lastSession: null },
        pictures: { presentations: 0, used: false, lastSession: null },
        art: { presentations: 0, used: false, lastSession: null },
        sound: { presentations: 0, used: false, lastSession: null },
        github: { presentations: 0, used: false, lastSession: null },
        pendulum: { presentations: 0, used: false, lastSession: null },
      },
    });
    await unchangedFailure("offer", "pictures", "first-play");
    expect(JSON.parse(run("offer", "notes", "first-play"))).toEqual({
      id: "notes",
      trigger: "first-play",
      presentation: 1,
    });
    await unchangedFailure("offer", "pictures", "look-refinement");
    run("begin-reply");
    // The person ignored notes and now reports another successful play in the same session.
    expect(JSON.parse(run("offer", "notes", "first-play"))).toEqual({
      id: "notes",
      trigger: "first-play",
      presentation: 2,
    });
    run("begin-reply");
    await unchangedFailure("offer", "notes", "first-play");
    run("offer", "pictures", "look-refinement");
    run("use", "pictures");
    run("start");
    await unchangedFailure("offer", "notes", "first-play");
    run("start");
    await unchangedFailure("offer", "notes", "first-play");
    await unchangedFailure("offer", "pictures", "look-refinement");
    run("use", "notes");
    const final = await state();
    expect(final.offers.notes).toEqual({ presentations: 2, used: true, lastSession: 1 });
    expect(final.offers.pictures).toEqual({ presentations: 1, used: true, lastSession: 1 });
    expect(final.session).toBe(3);
    const beforeRead = await readFile(file, "utf8");
    expect(JSON.parse(run("read"))).toEqual(final);
    expect(await readFile(file, "utf8")).toBe(beforeRead);
    execFileSync("git", ["add", ".clockgrove/make-a-world.json"], { cwd: world });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Skill tester",
        "-c",
        "user.email=skill@example.invalid",
        "commit",
        "-m",
        "Record capability use",
      ],
      { cwd: world },
    );
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: world, encoding: "utf8" })).toBe(
      "",
    );
  } finally {
    await rm(world, { recursive: true, force: true });
  }
});
