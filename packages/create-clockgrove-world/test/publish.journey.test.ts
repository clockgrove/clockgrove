import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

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
  const issues: { number: number; title: string; body: string; state: string }[] = [];
  const creations: { private: boolean; auto_init: boolean; name: string }[] = [];
  let repositoryExists = false;
  let interruptIssue = false;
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
        private: true,
        full_name: route === "/user/repos" ? "octocat/world" : "studio/world",
      });
    }
    if (route === "/repos/octocat/world" || route === "/repos/studio/world") {
      if (!repositoryExists) return send(404, { message: "Not Found" });
      return send(200, { private: !publicRepository, full_name: route.slice(7) });
    }
    if (route.endsWith("/git/ref/heads/main"))
      return main ? send(200, { object: { sha: main } }) : send(409, { message: "empty" });
    if (route.endsWith("/issues")) {
      if (request.method === "GET") {
        expect(new URL(request.url!, "http://localhost").searchParams.get("state")).toBe("all");
        return send(200, issues);
      }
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
    const publish = (github = "octocat/world", token = "fixture-token-not-a-secret") =>
      publishWorld({ directory: world, github, token }, { api, remoteUrl: remote });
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
    failAuth = true;
    await expect(publish()).rejects.toThrow("GitHub authentication");
    failAuth = false;
    expect(run(["rev-parse", "HEAD"], world).trim()).toBe(original);
    expect(await publish()).toBe("Published private world: https://github.com/octocat/world");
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
    expect(issues[0]!.body).toContain('"tick": "17"');
    expect(issues[0]!.body).toContain('"type": "move"');
    expect(issues[0]!.body).toContain(`Screenshot SHA-256: ${oid}`);
    await rm(path.join(world, ".git/clockgrove-publish.json"));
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
    expect(Object.keys(receipts.filed)).toHaveLength(2);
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
    repositoryExists = false;
    main = null;
    issues.length = 0;
    expect(await publish("studio/world")).toBe(
      "Published private world: https://github.com/studio/world",
    );
    expect(creations[1]).toEqual({ name: "world", private: true, auto_init: false });
    expect(issues).toHaveLength(2);
    expect(
      JSON.parse(await readFile(path.join(world, ".git/clockgrove-publish.json"), "utf8"))
        .repository,
    ).toBe("studio/world");
    expect(await readFile(path.join(world, ".git/config"), "utf8")).not.toContain("fixture-token");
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
