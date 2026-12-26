import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

it("replays a guided printworks brief, rejects a broken puzzle and checks the repaired game and salvage expedition", async () => {
  const cwd = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "printworks-"));
  onTestFinished(() => rm(cwd, { recursive: true, force: true }));
  const { commands } = JSON.parse(
    execFileSync(
      "npm",
      [
        "exec",
        "--offline",
        "--yes",
        "--package",
        process.env.SCAFFOLD_TEST_TARBALL!,
        "--",
        "make-a-world-install",
        "--harness",
        "codex",
      ],
      {
        cwd,
        encoding: "utf8",
        env: { ...process.env, npm_config_cache: process.env.SCAFFOLD_TEST_NPM_CACHE! },
      },
    ),
  );
  const skill = join(cwd, ".agents/skills/make-a-world");
  expect(await readFile(join(skill, "SKILL.md"), "utf8")).toContain("references/text.md");
  const guide = await readFile(join(skill, "references/text.md"), "utf8");
  for (const instruction of [
    "Wait for their explicit yes before writing look.json",
    "](paid.md)",
    "Run this after every change, including repairs",
    "clockgrove pack from-text --brief draft.json --out text-pack",
  ])
    expect(guide).toContain(instruction);

  const paid = await readFile(join(skill, "references/paid.md"), "utf8");
  for (const instruction of [
    "Wait for their explicit yes before setting the media budget",
    "budget-estimate.mjs",
    "Never publish or spend without separate approval for each.",
  ])
    expect(paid).toContain(instruction);

  const { calls } = JSON.parse(
    await readFile(join(import.meta.dirname, "fixtures/text-world.json"), "utf8"),
  );
  const [idea, approval, edit, repair, salvage] = calls;
  expect(idea.request).toContain("floating printworks");
  expect(idea.response).toContain("because the lamps will stand out");
  expect(approval.request).toContain("Yes to that look and text only");
  // Supply the installed CLI's optional Wrangler peer from the offline workspace.
  await symlink(
    join(import.meta.dirname, "../../../node_modules/wrangler"),
    join(cwd, "wrangler"),
    "dir",
  );
  const run = (status: number, ...args: string[]) => {
    const result = spawnSync(commands.clockgrove[0], ["pack", ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, NODE_PATH: cwd },
    });
    expect(result.status, result.stdout + result.stderr).toBe(status);
    return JSON.parse(result.stdout);
  };
  const compile = async (draft: unknown, out: string, status = 0) => {
    await writeFile(join(cwd, "draft.json"), JSON.stringify(draft));
    return run(status, "from-text", "--brief", "draft.json", "--out", out);
  };
  const draft = approval.response;
  const route = [
    { kind: "move", exit: "below" },
    { kind: "touch" },
    { kind: "light", target: "visitor-object-0" },
    { kind: "move", exit: "slide" },
    { kind: "move", exit: "forward" },
    { kind: "move", exit: "up" },
    { kind: "listen" },
    { kind: "light", target: "visitor-object-1" },
    { kind: "move", exit: "float" },
  ];
  expect((await compile(draft, "text-pack")).result.walkthrough).toEqual(route);
  const read = async (file: string) =>
    JSON.parse(await readFile(join(cwd, "text-pack", file), "utf8"));
  const policy = () => ({ ...draft.policy, presentation: draft.presentation });
  expect(await read("resources/policies/visitors.json")).toEqual(policy());
  expect(await read("presentation.json")).toEqual(draft.presentation);

  Object.assign(draft.policy.stateConditions[1], edit.response);
  const broken = await compile(draft, "broken", 1);
  expect(broken.refusal.code).toBe("UNREACHABLE_GOAL");
  expect(existsSync(join(cwd, "broken"))).toBe(false);
  expect(repair.request).toContain(broken.refusal.code);
  Object.assign(draft.policy.stateConditions[1], repair.response);
  expect((await compile(draft, "repaired")).result.walkthrough).toEqual(route);
  expect(run(0, "validate", "--pack", "repaired").result.packId).toBe("press.dawn");
  const { reports } = run(0, "check", "--pack", "repaired").result;
  expect(reports).toMatchObject([
    { pack: "repaired", runtime: `node/${process.version}` },
    {
      pack: "repaired",
      runtime: "Cloudflare-Workers (workerd)",
      bundleHash: reports[0].bundleHash,
    },
  ]);
  run(0, "build", "--pack", "repaired", "--out", "artifact.json");
  const visitors = await readFile(join(cwd, "repaired/resources/policies/visitors.json"));
  expect(JSON.parse(visitors.toString("utf8"))).toEqual(policy());
  const artifact = await readFile(join(cwd, "artifact.json"), "utf8");
  expect(artifact).toContain(JSON.stringify(visitors.toString("base64")));
  expect(run(0, "winnability", "--pack", "repaired").result.walkthrough).toEqual(route);

  const rescue = await compile(salvage.response, "salvage");
  expect(rescue.result.walkthrough).toEqual([
    "take torch",
    "go in",
    "light",
    "go aft",
    "take stamp",
    "go fore",
    "go out",
  ]);
  expect(rescue.result.recoveries).toBe(66);
});
