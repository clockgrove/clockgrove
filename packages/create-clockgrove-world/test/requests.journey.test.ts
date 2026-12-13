import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("request CLI retains private notes, verified issue links and exactly one completed notice", async () => {
  const world = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "world-requests-"));
  const helper = path.resolve(
    import.meta.dirname,
    "../plugin/skills/make-a-world/scripts/requests.mjs",
  );
  const file = path.join(world, "world-notes/requests.json");
  const run = (command: string, id?: string, payload?: unknown, cwd = world) =>
    JSON.parse(
      execFileSync(process.execPath, [helper, command, ...(id ? [id] : [])], {
        cwd,
        encoding: "utf8",
        input: payload === undefined ? "" : JSON.stringify(payload),
        stdio: ["pipe", "pipe", "pipe"],
      }),
    );
  const unchangedFailure = async (command: string, id: string, payload: unknown) => {
    const before = await readFile(file, "utf8");
    expect(() => run(command, id, payload)).toThrow();
    expect(await readFile(file, "utf8")).toBe(before);
  };
  try {
    execFileSync("git", ["init", "--initial-branch=main", world]);
    expect(run("read")).toEqual({ format: "world-requests/1", requests: [] });
    const input = {
      capability: "Move between stacked floors using stairs",
      note: "Can Mira climb to the attic in our moonlit bakery?",
      alternative: "Use a doorway between the two places for now",
      source: "feedback/first-play.json",
    };
    expect(run("record", "r1", input)).toEqual({
      id: "r1",
      ...input,
      worldIssue: null,
      upstream: null,
      notified: false,
    });
    run("record", "r1", input);
    expect(run("read").requests).toHaveLength(1);
    await unchangedFailure("record", "r1", { ...input, capability: "Fly" });
    await unchangedFailure("record", "r2", { ...input, note: "" });
    const upstream = "https://github.com/clockgrove/clockgrove/issues/1027";
    const worldIssue = "https://github.com/player/private-world/issues/3";
    await unchangedFailure("link", "r1", {
      upstream: "https://github.com/another/project/issues/1027",
      worldIssue,
    });
    await unchangedFailure("link", "r1", { upstream, worldIssue: upstream });
    expect(run("link", "r1", { upstream, worldIssue })).toMatchObject({
      upstream,
      worldIssue,
      notified: false,
    });
    run("link", "r1", { upstream, worldIssue });
    await unchangedFailure("link", "r1", {
      upstream: "https://github.com/clockgrove/clockgrove/issues/1028",
      worldIssue,
    });
    await unchangedFailure("observe", "r1", {
      html_url: "https://github.com/clockgrove/clockgrove/issues/1028",
      state: "closed",
      state_reason: "completed",
    });
    const observation = { html_url: upstream, state: "open", state_reason: null };
    expect(run("observe", "r1", observation)).toEqual({ notice: null });
    expect(
      run("observe", "r1", { ...observation, state: "closed", state_reason: "not_planned" }),
    ).toEqual({ notice: null });
    const completed = { ...observation, state: "closed", state_reason: "completed" };
    expect(run("observe", "r1", completed)).toEqual({
      notice: { id: "r1", capability: input.capability, url: upstream },
    });
    expect(run("read").requests[0]).toMatchObject({ notified: true, note: input.note });
    expect(run("observe", "r1", observation)).toEqual({ notice: null });
    expect(run("observe", "r1", completed)).toEqual({ notice: null });
    const nested = path.join(world, "nested");
    await mkdir(nested);
    expect(() => run("read", undefined, undefined, nested)).toThrow();
    execFileSync("git", ["add", "world-notes/requests.json"], { cwd: world });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=World maker",
        "-c",
        "user.email=maker@example.invalid",
        "commit",
        "-m",
        "Record asks",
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
