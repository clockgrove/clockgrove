import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { writeServiceSeams } from "./service-seams.js";

// Provider-only fake: official SDK over loopback HTTP; Git, commits, packed CLI and LFS are real.
it("publishes packed worlds with private API contracts, real LFS and interruption-safe feedback", async () => {
  const scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "publish-world-"));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: path.join(scratch, "global-gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const run = (args: string[], cwd: string, extra = {}) =>
    execFileSync("git", args, {
      cwd,
      env: { ...env, ...extra },
      encoding: "utf8",
      timeout: 30_000,
    });
  const world = path.join(scratch, "world");
  const remote = path.join(scratch, "remote.git");
  let issues: { number: number; title: string; body: string; state: string }[] = [];
  const creations: { private: boolean; auto_init: boolean; name: string }[] = [];
  let repositoryExists = false;
  let repositoryId = 100;
  let markerBarrier: (() => void)[] | null = null;
  let interruptIssue = false;
  let failBeforeIssue = false;
  let publicRepository = false;
  let main: string | null = null;
  let failAuth = false;
  let requests = 0;
  const server = createServer(async (request, response) => {
    requests++;
    expect(request.headers.authorization).toBe("token fixture-token-not-a-secret");
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const data = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const route = decodeURIComponent(new URL(request.url!, "http://localhost").pathname);
    const send = (status: number, body: unknown) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (failAuth) return send(401, { message: "fixture-token-not-a-secret" });
    if (route === "/user") return send(200, { login: "octocat", id: 42 });
    if (request.method === "POST" && (route === "/user/repos" || route === "/orgs/studio/repos")) {
      creations.push(data);
      repositoryExists = true;
      return send(201, {
        id: repositoryId,
        private: true,
        full_name: route === "/user/repos" ? "octocat/world" : "studio/world",
      });
    }
    if (route === "/repos/octocat/world" || route === "/repos/studio/world") {
      if (!repositoryExists) return send(404, { message: "Not Found" });
      return send(200, { id: repositoryId, private: !publicRepository, full_name: route.slice(7) });
    }
    if (route.endsWith("/git/ref/heads/main"))
      return main ? send(200, { object: { sha: main } }) : send(409, { message: "empty" });
    if (route.endsWith("/issues")) {
      if (request.method === "GET") {
        expect(new URL(request.url!, "http://localhost").searchParams.get("state")).toBe("all");
        if (markerBarrier) {
          const snapshot = [...issues];
          markerBarrier.push(() => send(200, snapshot));
          if (markerBarrier.length === 2) {
            const waiting = markerBarrier;
            markerBarrier = null;
            for (const release of waiting) release();
          }
          return;
        }
        return send(200, issues);
      }
      if (failBeforeIssue) return send(500, { message: "ambiguous issue request" });
      issues.push({ number: issues.length + 1, ...data, state: "closed" });
      if (interruptIssue) {
        interruptIssue = false;
        return send(500, { message: "response lost after issue creation" });
      }
      return send(201, issues.at(-1));
    }
    return send(500, { message: `Unexpected ${request.method} ${route}` });
  });
  try {
    await writeFile(env.GIT_CONFIG_GLOBAL, "");
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const unpack = path.join(scratch, "unpack");
    await mkdir(unpack);
    execFileSync("tar", ["-xzf", process.env.SCAFFOLD_TEST_TARBALL!, "-C", unpack]);
    const bin = path.join(unpack, "package/bin");
    const { publishWorld } = await import(pathToFileURL(path.join(bin, "publish.mjs")).href);
    const { GitHubPublisher } = await import(pathToFileURL(path.join(bin, "github.mjs")).href);
    const api = new GitHubPublisher("fixture-token-not-a-secret", {
      baseUrl: `http://127.0.0.1:${address.port}`,
    });
    let activeRemote = remote;
    const publish = (
      github = "octocat/world",
      token = "fixture-token-not-a-secret",
      directory = world,
    ) => publishWorld({ directory, github, token }, { api, remoteUrl: activeRemote });
    run(["init", "--initial-branch=main", world], scratch);
    run(["init", "--bare", "--initial-branch=main", remote], scratch);
    run(["config", "user.name", "World author"], world);
    run(["config", "user.email", "world-author@users.invalid"], world);
    run(["config", "core.hooksPath", ".git/hooks"], world);
    run(["lfs", "install", "--local"], world);
    await writeFile(
      path.join(world, "package.json"),
      JSON.stringify({
        scripts: { check: "node .clockgrove/check.mjs" },
        clockgrove: { revision: "fixture" },
      }),
    );
    const templates = path.resolve(import.meta.dirname, "../templates/world");
    for (const entry of await readdir(templates))
      await cp(path.join(templates, entry), path.join(world, entry.replace(/^_/u, ".")), {
        recursive: true,
      });
    await mkdir(path.join(world, "art"));
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==",
      "base64",
    );
    await writeFile(path.join(world, "art/scene.png"), png);
    run(["add", "."], world);
    run(["commit", "-m", "Scaffold"], world);
    const original = run(["rev-parse", "HEAD"], world).trim();
    const tree = run(["rev-parse", "HEAD^{tree}"], world).trim();
    const feedback = {
      format: "world-feedback/1",
      pack: { id: "fixture", version: "1.0.0" },
      playerId: "player",
      note: "The lamp needs a sign",
      position: ["1", "2"],
      tick: "17",
      nearest: { id: "lamp", label: "Lamp" },
      screenshot: { mimeType: "image/png", base64: png.toString("base64") },
      commands: [{ type: "move", vector: [1, 0] }],
    };
    await writeFile(path.join(world, "feedback.json"), JSON.stringify(feedback));
    await writeFile(path.join(world, "unrelated.json"), "null\n");
    await mkdir(path.join(world, "reference-images"));
    await writeFile(
      path.join(world, "reference-images/ignored.json"),
      JSON.stringify({ ...feedback, note: "Never upload" }),
    );
    await expect(publish("invalid")).rejects.toThrow("owner/name");
    await expect(publish("octocat/world", "")).rejects.toThrow("Set GH_TOKEN");
    expect(requests).toBe(0);
    // Each break of the game target's Feedback contract fails before any remote work.
    for (const invalid of [
      { ...feedback, position: [1, 2] },
      { ...feedback, nearest: undefined },
      { ...feedback, nearest: { id: "lamp" } },
      { ...feedback, nearest: { id: "lamp", label: 7 } },
      { ...feedback, pack: ["fixture", "1.0.0"] },
      { ...feedback, screenshot: { mimeType: "image/png", base64: "not base64!" } },
      { ...feedback, screenshot: { mimeType: "image/png", base64: "iVBORw0KGgo" } },
      {
        ...feedback,
        screenshot: { mimeType: "image/png", base64: Buffer.from("GIF89a").toString("base64") },
      },
    ]) {
      await writeFile(path.join(world, "invalid.json"), JSON.stringify(invalid));
      await expect(publish()).rejects.toThrow("Invalid world-feedback/1 record: invalid.json");
    }
    await rm(path.join(world, "invalid.json"));
    expect(requests).toBe(0);
    expect(run(["remote"], world)).toBe("");
    failAuth = true;
    await expect(publish()).rejects.toThrow("GitHub authentication");
    failAuth = false;
    expect(run(["rev-parse", "HEAD"], world).trim()).toBe(original);
    const wrongLfs = path.join(scratch, "wrong-lfs.git");
    run(["init", "--bare", wrongLfs], scratch);
    run(["remote", "add", "origin", remote], world);
    // A stored SSH push URL must not be tried by a token publish, and stays in the person's config.
    const sshPush = "git@github.com:octocat/world.git";
    run(["config", "--add", "remote.origin.pushurl", sshPush], world);
    for (const key of [
      "lfs.url",
      "lfs.pushurl",
      "remote.origin.lfsurl",
      "remote.origin.lfspushurl",
    ])
      run(["config", key, wrongLfs], world);
    process.env.GIT_SSH_COMMAND = "false";
    try {
      expect(await publish()).toBe("Published private world: https://github.com/octocat/world");
    } finally {
      delete process.env.GIT_SSH_COMMAND;
    }
    expect(await readdir(wrongLfs)).not.toContain("lfs");
    expect(run(["config", "--get-all", "remote.origin.pushurl"], world).trim()).toBe(sshPush);
    run(["config", "--unset-all", "remote.origin.pushurl"], world);
    for (const key of [
      "lfs.url",
      "lfs.pushurl",
      "remote.origin.lfsurl",
      "remote.origin.lfspushurl",
    ])
      run(["config", "--unset", key], world);
    expect(creations).toEqual([{ name: "world", private: true, auto_init: false }]);
    const pushed = run(["rev-parse", "main"], remote).trim();
    main = pushed;
    expect(pushed).not.toBe(original);
    expect(run(["rev-parse", "HEAD^{tree}"], world).trim()).toBe(tree);
    expect(run(["log", "-1", "--format=%an <%ae>|%ce"], remote).trim()).toBe(
      "World author <42+octocat@users.noreply.github.com>|42+octocat@users.noreply.github.com",
    );
    const oid = createHash("sha256").update(png).digest("hex");
    expect(run(["show", "main:art/scene.png"], remote)).toContain(`oid sha256:${oid}`);
    expect(
      await readFile(path.join(remote, "lfs/objects", oid.slice(0, 2), oid.slice(2, 4), oid)),
    ).toEqual(png);
    expect(issues).toHaveLength(1);
    expect(issues[0]!.body).toContain('"tick":"17"');
    expect(issues[0]!.body).toContain('"type":"move"');
    expect(issues[0]!.body).toContain(`Screenshot SHA-256: ${oid}`);
    const receipt = path.join(world, ".git/clockgrove-publish.json");
    for (const damaged of ["{", '{"repositories":{"100":{"invalid":true}}}']) {
      await writeFile(receipt, damaged);
      await expect(publish()).rejects.toThrow(
        "Restore a valid backup or move the damaged receipt aside and run publish again to rebuild it from issue markers and remote claims.",
      );
      expect(await readFile(receipt, "utf8")).toBe(damaged);
    }
    await rm(receipt);
    await publish();
    expect(issues).toHaveLength(1);
    expect(run(["rev-parse", "HEAD"], world).trim()).toBe(pushed);
    await writeFile(
      path.join(world, "feedback2.json"),
      JSON.stringify({ ...feedback, note: "Second note" }),
    );
    interruptIssue = true;
    await expect(publish()).rejects.toThrow("feedback filing was interrupted");
    expect(issues).toHaveLength(2);
    await publish();
    expect(issues).toHaveLength(2);
    const receipts = JSON.parse(
      await readFile(path.join(world, ".git/clockgrove-publish.json"), "utf8"),
    );
    expect(receipts.destination).toEqual({ id: 100, fullName: "octocat/world" });
    expect(Object.keys(receipts.repositories[100])).toHaveLength(2);
    issues[0]!.body = "An edited issue body with its marker removed";
    issues[1]!.body = "Another removed marker";
    await publish();
    expect(issues).toHaveLength(2);
    expect(
      JSON.parse(await readFile(path.join(world, ".git/clockgrove-publish.json"), "utf8")),
    ).toEqual(receipts);
    await writeFile(path.join(world, "authored.txt"), "Keep real author\n");
    run(["add", "authored.txt"], world);
    run(["commit", "-m", "Real author"], world, {
      GIT_AUTHOR_NAME: "Another person",
      GIT_AUTHOR_EMAIL: "person@example.test",
    });
    const realAuthor = run(["rev-parse", "HEAD"], world).trim();
    await publish();
    expect(run(["rev-parse", "main"], remote).trim()).toBe(realAuthor);
    expect(run(["log", "-1", "--format=%ae"], remote).trim()).toBe("person@example.test");
    main = realAuthor;
    run(["config", "user.email", "world-author@users.invalid"], world);
    run(["commit", "--allow-empty", "-m", "Later placeholder"], world);
    await publish();
    expect(run(["rev-parse", "HEAD^"], world).trim()).toBe(realAuthor);
    expect(run(["log", "-1", "--format=%ae"], world).trim()).toBe(
      "42+octocat@users.noreply.github.com",
    );
    main = run(["rev-parse", "HEAD"], world).trim();
    const rawTree = run(["rev-parse", "HEAD^{tree}"], world).trim();
    const beforeBytes = Buffer.from(
      `tree ${rawTree}\nparent ${main}\nauthor Andr\xe9 <world-author@users.invalid> 1234567890 +0000\ncommitter Ren\xe9 <world-author@users.invalid> 1234567890 +0000\nencoding ISO-8859-1\n\nCaf\xe9 message\n`,
      "latin1",
    );
    const rawCommit = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
      cwd: world,
      env,
      input: beforeBytes,
      encoding: "utf8",
    }).trim();
    run(["update-ref", "refs/heads/main", rawCommit], world);
    await publish();
    const expectedBytes = Buffer.from(
      beforeBytes
        .toString("latin1")
        .replaceAll("<world-author@users.invalid>", "<42+octocat@users.noreply.github.com>"),
      "latin1",
    );
    expect(execFileSync("git", ["cat-file", "commit", "main"], { cwd: remote, env })).toEqual(
      expectedBytes,
    );
    run(["config", "user.email", "world-author@users.invalid"], world);
    run(["checkout", "-b", "published-side"], world);
    run(["commit", "--allow-empty", "-m", "Published side placeholder"], world);
    const side = run(["rev-parse", "HEAD"], world).trim();
    run(["push", "origin", "published-side"], world);
    run(["checkout", "main"], world);
    run(["commit", "--allow-empty", "-m", "Unpushed divergent main"], world);
    run(["merge", "--no-ff", "published-side", "-m", "Merge published placeholder"], world);
    await publish();
    expect(run(["rev-parse", "main^2"], remote).trim()).toBe(side);
    expect(run(["log", "-1", "--format=%ae", side], remote).trim()).toBe(
      "world-author@users.invalid",
    );
    const clone = path.join(scratch, "clone");
    run(["clone", remote, clone], scratch);
    run(["lfs", "install", "--local"], clone);
    run(["lfs", "pull"], clone);
    for (const directory of [world, clone])
      await writeFile(
        path.join(directory, "concurrent.json"),
        JSON.stringify({ ...feedback, note: "Concurrent note" }),
      );
    markerBarrier = [];
    const concurrentScans = markerBarrier;
    const concurrent = await Promise.allSettled([
      publish(),
      publish("octocat/world", "fixture-token-not-a-secret", clone),
    ]);
    expect(concurrentScans).toHaveLength(2);
    expect(
      concurrent.filter((result) => result.status === "fulfilled").length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      issues.filter((issue) => issue.title === "World feedback: Concurrent note"),
    ).toHaveLength(1);
    await publish("octocat/world", "fixture-token-not-a-secret", clone);
    expect(issues).toHaveLength(3);

    await writeFile(
      path.join(world, "uncertain.json"),
      JSON.stringify({ ...feedback, note: "Uncertain request" }),
    );
    failBeforeIssue = true;
    await expect(publish()).rejects.toThrow("feedback filing was interrupted");
    failBeforeIssue = false;
    const digest = createHash("sha256")
      .update(await readFile(path.join(world, "uncertain.json")))
      .digest("hex");
    await expect(publish()).rejects.toThrow(
      `World pushed, but feedback filing was interrupted. Feedback claim refs/clockgrove-feedback/${digest} is pending. ` +
        "After all publishers stop, the owner must check open and closed issues in octocat/world. " +
        `Restore <!-- clockgrove-feedback:v1:${digest} --> at the end of the existing issue, ` +
        "or delete only that remote claim ref after confirming no issue was created. Then run publish again.",
    );
    expect(issues).toHaveLength(3);
    await rm(path.join(world, "uncertain.json"));
    publicRepository = true;
    await expect(publish()).rejects.toThrow("private repository setup failed");
    publicRepository = false;
    run(["remote", "set-url", "origin", path.join(scratch, "wrong.git")], world);
    const before = requests;
    await expect(publish()).rejects.toThrow("origin does not match");
    expect(requests).toBe(before);
    run(["remote", "set-url", "origin", remote], world);
    run(["checkout", "-b", "other"], world);
    await expect(publish()).rejects.toThrow("branch main");
    run(["checkout", "main"], world);
    await writeFile(path.join(world, "authored.txt"), "Uncommitted\n");
    await expect(publish()).rejects.toThrow("Commit tracked changes");
    run(["checkout", "--", "authored.txt"], world);
    await mkdir(path.join(world, ".git/clockgrove-publish.lock"));
    await expect(publish()).rejects.toThrow("Publish is locked");
    await rm(path.join(world, ".git/clockgrove-publish.lock"), { recursive: true });
    const firstIssues = issues;
    const firstRemote = activeRemote;
    const firstMain = run(["rev-parse", "main"], firstRemote).trim();
    repositoryExists = false;
    repositoryId = 200;
    issues = [];
    activeRemote = path.join(scratch, "second.git");
    run(["init", "--bare", "--initial-branch=main", activeRemote], scratch);
    run(["remote", "set-url", "origin", activeRemote], world);
    expect(await publish("studio/world")).toBe(
      "Published private world: https://github.com/studio/world",
    );
    expect(run(["rev-parse", "main"], activeRemote).trim()).toBe(firstMain);
    expect(run(["rev-parse", "main"], world).trim()).toBe(firstMain);
    expect(creations[1]).toEqual({ name: "world", private: true, auto_init: false });
    expect(issues).toHaveLength(3);
    issues = firstIssues;
    activeRemote = firstRemote;
    repositoryId = 100;
    run(["remote", "set-url", "origin", activeRemote], world);
    for (const issue of issues) issue.body = "Marker edited away";
    await publish();
    expect(issues).toHaveLength(3);
    const destinations = JSON.parse(
      await readFile(path.join(world, ".git/clockgrove-publish.json"), "utf8"),
    ).repositories;
    expect(Object.keys(destinations).sort()).toEqual(["100", "200"]);
    expect(Object.keys(destinations[100])).toHaveLength(3);
    await rm(path.join(clone, ".git/clockgrove-publish.json"));
    await publish("octocat/world", "fixture-token-not-a-secret", clone);
    expect(issues).toHaveLength(3);
    repositoryId = 300;
    issues = [];
    activeRemote = path.join(scratch, "recreated.git");
    run(["init", "--bare", "--initial-branch=main", activeRemote], scratch);
    run(["remote", "set-url", "origin", activeRemote], world);
    await publish();
    expect(issues).toHaveLength(3);
    // A full 256-command history never blocks publishing; session-shaped commands fit compactly.
    const history = Array.from({ length: 256 }, (_, index) =>
      index % 2
        ? {
            kind: "advance",
            key: `input-arrive-${index - 1}`,
            mode: "fast-forward",
            to: { $bigint: String(60_000 + index * 10) },
          }
        : {
            kind: "command",
            key: `input-${index}`,
            type: "movement.start",
            version: 1,
            payload: {
              objectId: "brief.player",
              destination: {
                kind: "pose",
                pose: {
                  frameId: "brief.ground",
                  frameVersion: 1,
                  coordinates: [{ $bigint: String(index * 10) }, { $bigint: "100" }],
                },
              },
              unitsPerSecond: { $bigint: "1000" },
            },
          },
    );
    const asks = Array.from({ length: 256 }, (_, index) => ({
      kind: "ask",
      key: `interact-${index}`,
      actor: "brief.landmark-3",
      question: `Question ${index}: ${"what is written on the lamp? ".repeat(14)}`,
    }));
    const full = { ...feedback, note: "Full history", commands: history };
    const oversized = { ...feedback, note: "Oversized history", commands: asks };
    await writeFile(path.join(world, "full.json"), JSON.stringify(full));
    await writeFile(path.join(world, "oversized.json"), JSON.stringify(oversized));
    await publish();
    expect(issues).toHaveLength(5);
    const marker = (record: unknown) =>
      `<!-- clockgrove-feedback:v1:${createHash("sha256").update(JSON.stringify(record)).digest("hex")} -->`;
    const fullBody = issues.find((issue) => issue.title === "World feedback: Full history")!.body;
    expect(fullBody.length).toBeLessThanOrEqual(65_536);
    expect(fullBody).toContain(JSON.stringify(history));
    expect(fullBody).not.toContain("left out");
    expect(fullBody.endsWith(marker(full))).toBe(true);
    const cutBody = issues.find(
      (issue) => issue.title === "World feedback: Oversized history",
    )!.body;
    expect(cutBody.length).toBeLessThanOrEqual(65_536);
    expect(cutBody.endsWith(marker(oversized))).toBe(true);
    const [, note, details, omission] = cutBody.split("\n\n");
    expect(note).toBe("Oversized history");
    const kept = JSON.parse(details!);
    expect(kept).toEqual({
      format: "world-feedback/1",
      pack: feedback.pack,
      playerId: "player",
      tick: "17",
      position: ["1", "2"],
      nearest: feedback.nearest,
      commands: asks.slice(-kept.commands.length),
    });
    expect(kept.commands.length).toBeGreaterThan(0);
    expect(omission).toBe(
      `${256 - kept.commands.length} earlier commands were left out to fit GitHub's issue size limit; the full record stays in the world's local feedback file oversized.json.`,
    );
    expect(cutBody).toContain(`Screenshot SHA-256: ${oid}`);
    // One more kept command would not have fit.
    expect(
      cutBody
        .replace(
          details!,
          JSON.stringify({ ...kept, commands: asks.slice(-kept.commands.length - 1) }),
        )
        .replace(omission!, omission!.replace(/^\d+/u, String(255 - kept.commands.length))).length,
    ).toBeGreaterThan(65_536);
    await rm(path.join(world, "full.json"));
    await rm(path.join(world, "oversized.json"));
    expect(await readFile(path.join(world, ".git/config"), "utf8")).not.toContain("fixture-token");
    // The packed CLI's own successful publish: only its default API and remote are swapped for the
    // loopback stand-in and the bare repository, through a module hook; its call is unchanged.
    const seams = await writeServiceSeams(scratch);
    await writeFile(
      path.join(world, "cli.json"),
      JSON.stringify({ ...feedback, note: "From CLI" }),
    );
    run(["commit", "--allow-empty", "-m", "Published by the CLI"], world);
    const cliHead = run(["rev-parse", "HEAD"], world).trim();
    const hook = path.join(world, ".git/hooks/pre-push");
    const lfsHook = await readFile(hook, "utf8");
    await writeFile(
      hook,
      `#!/bin/sh
test -z "\${GH_TOKEN+x}\${GITHUB_TOKEN+x}" || exit 1
test "$(git config --get-all http.https://github.com/.extraheader)" = "AUTHORIZATION: basic eC1hY2Nlc3MtdG9rZW46Zml4dHVyZS10b2tlbi1ub3QtYS1zZWNyZXQ=" || exit 1
echo checked > .git/header-check
${lfsHook}`,
    );
    const published = await promisify(execFile)(
      process.execPath,
      ["--import", seams, path.join(bin, "cli.mjs"), "publish", "--github", "octocat/world"],
      {
        cwd: world,
        env: {
          ...env,
          GH_TOKEN: "fixture-token-not-a-secret",
          GITHUB_TOKEN: "unused-fixture-token",
          CLOCKGROVE_TEST_API: `http://127.0.0.1:${address.port}`,
          CLOCKGROVE_TEST_REMOTE: activeRemote,
        },
        encoding: "utf8",
      },
    );
    expect(await readFile(path.join(world, ".git/header-check"), "utf8")).toBe("checked\n");
    expect(published.stdout).toBe("Published private world: https://github.com/octocat/world\n");
    expect(run(["rev-parse", "main"], activeRemote).trim()).toBe(cliHead);
    expect(issues.map((issue) => issue.title).at(-1)).toBe("World feedback: From CLI");
    expect(issues).toHaveLength(6);
    await rm(path.join(world, "cli.json"));
    const missing = execFileSync(process.execPath, [path.join(bin, "cli.mjs"), "--help"], {
      env,
      encoding: "utf8",
    });
    expect(missing).toContain("publish --github");
    for (const args of [
      ["publish", "--github", "octocat/world"],
      ["--github", "octocat/world", "--brief", "missing", "--dir", "new"],
    ]) {
      try {
        execFileSync(process.execPath, [path.join(bin, "cli.mjs"), ...args], {
          cwd: world,
          env: { ...env, GH_TOKEN: "", GITHUB_TOKEN: "" },
          stdio: "pipe",
        });
        throw new Error("Expected token refusal");
      } catch (error) {
        expect(String((error as { stderr: Buffer }).stderr)).toContain(
          "Set GH_TOKEN or GITHUB_TOKEN",
        );
      }
    }
    expect(requests).toBeGreaterThan(0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(scratch, { recursive: true, force: true });
  }
});
