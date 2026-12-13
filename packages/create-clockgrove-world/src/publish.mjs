import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { git, gitEnvironment } from "./git.mjs";
import { GitHubPublisher } from "./github.mjs";

export function githubName(value) {
  if (
    !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\/[a-zA-Z0-9_.-]+$/u.test(value ?? "") ||
    value.split("/")[1] === "." ||
    value.split("/")[1] === ".."
  )
    throw new Error("--github must be an owner/name pair.");
  return value.split("/");
}
export function publishingToken(environment = process.env) {
  const token = environment.GH_TOKEN || environment.GITHUB_TOKEN;
  if (!token?.trim())
    throw new Error("Set GH_TOKEN or GITHUB_TOKEN to your own GitHub token before publishing.");
  return token;
}
function rewrite(directory, remote, email) {
  const head = git(directory, ["rev-parse", "refs/heads/main"]).trim();
  if (remote) git(directory, ["merge-base", "--is-ancestor", remote, head]);
  const commits = git(directory, [
    "rev-list",
    "--reverse",
    "--topo-order",
    head,
    ...(remote ? ["--not", remote] : []),
  ])
    .trim()
    .split("\n")
    .filter(Boolean);
  const rewritten = new Map();
  for (const commit of commits) {
    const original = git(directory, ["cat-file", "commit", commit]);
    const split = original.indexOf("\n\n");
    let headers = original.slice(0, split);
    headers = headers
      .replace(
        /^parent ([a-f0-9]+)$/gmu,
        (_, parent) => `parent ${rewritten.get(parent) ?? parent}`,
      )
      .replace(
        /^(author|committer) (.*) <world-author@users\.invalid> (.*)$/gmu,
        (_, role, name, date) => `${role} ${name} <${email}> ${date}`,
      );
    const content = headers + original.slice(split);
    if (content !== original && /^gpgsig /mu.test(headers))
      throw new Error(
        "Cannot rewrite a signed placeholder commit; replace its placeholder identity locally first.",
      );
    rewritten.set(
      commit,
      content === original
        ? commit
        : git(directory, ["hash-object", "-t", "commit", "-w", "--stdin"], {
            input: content,
          }).trim(),
    );
  }
  const next = rewritten.get(head) ?? head;
  if (next !== head) git(directory, ["update-ref", "refs/heads/main", next, head]);
}
async function feedbackRecords(directory) {
  const names = new Set(
    git(directory, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
      .split("\0")
      .filter((name) => name.endsWith(".json")),
  );
  const records = new Map();
  for (const name of names) {
    const filename = path.join(directory, name);
    if (!(await realpath(filename)).startsWith(`${directory}${path.sep}`))
      throw new Error("Feedback file must remain inside the world.");
    let record;
    try {
      record = JSON.parse(await readFile(filename, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (!record || typeof record !== "object" || record.format !== "world-feedback/1") continue;
    if (
      typeof record.note !== "string" ||
      !record.note.trim() ||
      record.note.length > 4096 ||
      !record.pack ||
      typeof record.pack.id !== "string" ||
      typeof record.pack.version !== "string" ||
      typeof record.playerId !== "string" ||
      typeof record.tick !== "string" ||
      !Array.isArray(record.position) ||
      !Array.isArray(record.commands) ||
      record.commands.length > 256 ||
      record.screenshot?.mimeType !== "image/png" ||
      typeof record.screenshot.base64 !== "string"
    )
      throw new Error(`Invalid world-feedback/1 record: ${name}`);
    const serialized = JSON.stringify(record);
    const digest = createHash("sha256").update(serialized).digest("hex");
    const { screenshot, ...details } = record;
    const screenshotDigest = createHash("sha256")
      .update(Buffer.from(screenshot.base64, "base64"))
      .digest("hex");
    const body = `World feedback from ${name}\n\n${record.note}\n\n${JSON.stringify(details, null, 2)}\n\nScreenshot SHA-256: ${screenshotDigest}\nThe original PNG is retained in the local feedback record.\n\n<!-- clockgrove-feedback:v1:${digest} -->`;
    // GitHub's issue body limit; never silently truncate replay evidence.
    if (body.length > 65536)
      throw new Error(`Feedback exceeds GitHub's 65536-character issue body limit: ${name}`);
    records.set(digest, {
      title: `World feedback: ${record.note.split("\n")[0].slice(0, 256 - "World feedback: ".length)}`,
      body,
    });
  }
  return records;
}

export async function publishWorld({ directory, github, token }, services = {}) {
  const [owner, name] = githubName(github);
  if (!token?.trim()) publishingToken({});
  directory = await realpath(directory);
  if ((await realpath(git(directory, ["rev-parse", "--show-toplevel"]).trim())) !== directory)
    throw new Error("Run publish inside the world repository root.");
  const manifest = JSON.parse(await readFile(path.join(directory, "package.json"), "utf8"));
  if (!manifest.clockgrove?.revision || manifest.scripts?.check !== "node .clockgrove/check.mjs")
    throw new Error("Publish must run inside a scaffolded Clockgrove world.");
  if (git(directory, ["branch", "--show-current"]).trim() !== "main")
    throw new Error("Publish requires branch main.");
  if (git(directory, ["status", "--porcelain", "--untracked-files=no"]).trim())
    throw new Error("Commit tracked changes before publishing.");
  git(directory, ["lfs", "version"]);
  const metadata = git(directory, ["rev-parse", "--absolute-git-dir"]).trim();
  const lock = path.join(metadata, "clockgrove-publish.lock");
  try {
    await mkdir(lock);
  } catch (error) {
    if (error.code === "EEXIST")
      throw new Error(
        `Publish is locked; after confirming no publisher is running, remove ${lock}.`,
      );
    throw error;
  }
  try {
    const records = await feedbackRecords(directory);
    const remote = services.remoteUrl ?? `https://github.com/${owner}/${name}.git`;
    const origins = git(directory, ["remote"]).trim().split("\n");
    const hasOrigin = origins.includes("origin");
    if (hasOrigin) {
      const urls = [
        ...git(directory, ["remote", "get-url", "--all", "origin"]).trim().split("\n"),
        ...git(directory, ["remote", "get-url", "--push", "--all", "origin"]).trim().split("\n"),
      ];
      const allowed = services.remoteUrl
        ? [remote]
        : [remote, `git@github.com:${owner}/${name}.git`, `https://github.com/${owner}/${name}`];
      if (urls.some((url) => !allowed.includes(url)))
        throw new Error("origin does not match --github; refusing to publish.");
    }
    const api = services.api ?? new GitHubPublisher(token);
    let user;
    let remoteHead;
    try {
      user = await api.user();
      if (!Number.isSafeInteger(user.id) || user.id <= 0 || !/^[a-zA-Z0-9-]+$/u.test(user.login))
        throw new Error("Invalid authenticated GitHub identity.");
      await api.repository(owner, name, user.login);
      remoteHead = await api.main(owner, name);
    } catch {
      throw new Error(
        "GitHub authentication or private repository setup failed; check your token and repository permissions.",
      );
    }
    rewrite(directory, remoteHead, `${user.id}+${user.login}@users.noreply.github.com`);
    if (
      git(directory, ["config", "--default", "", "--get", "user.email"]).trim() ===
      "world-author@users.invalid"
    )
      git(directory, [
        "config",
        "--local",
        "user.email",
        `${user.id}+${user.login}@users.noreply.github.com`,
      ]);
    if (!hasOrigin) git(directory, ["remote", "add", "origin", remote]);
    const env = {
      ...gitEnvironment(),
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "4",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
      GIT_CONFIG_KEY_2: "remote.origin.url",
      GIT_CONFIG_VALUE_2: remote,
      GIT_CONFIG_KEY_3: "remote.origin.pushurl",
      GIT_CONFIG_VALUE_3: remote,
    };
    // LFS resolves its transport from a named remote, including the standalone file adapter.
    git(directory, ["lfs", "push", "--all", "origin", "main"], { env });
    git(directory, ["push", "origin", "refs/heads/main:refs/heads/main"], { env });
    try {
      const filed = await api.markers(owner, name);
      const receipt = path.join(metadata, "clockgrove-publish.json");
      let receipts = {};
      try {
        const previous = JSON.parse(await readFile(receipt, "utf8"));
        if (previous.repository?.toLowerCase() === github.toLowerCase()) {
          if (
            !previous.filed ||
            typeof previous.filed !== "object" ||
            Array.isArray(previous.filed) ||
            Object.entries(previous.filed).some(
              ([key, value]) =>
                !/^[a-f0-9]{64}$/u.test(key) ||
                (value !== true && (!Number.isSafeInteger(value) || value <= 0)),
            )
          )
            throw new Error("Invalid publishing receipt; recover it before publishing again.");
          receipts = previous.filed;
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      for (const digest of filed) receipts[digest] ??= true;
      const save = async () => {
        await writeFile(
          `${receipt}.tmp`,
          `${JSON.stringify({ repository: github, filed: receipts }, null, 2)}\n`,
        );
        await rename(`${receipt}.tmp`, receipt);
      };
      await save();
      for (const [digest, record] of records) {
        if (Object.hasOwn(receipts, digest)) continue;
        const issue = await api.feedback(owner, name, record.title, record.body);
        receipts[digest] = issue;
        await save();
      }
    } catch {
      throw new Error(
        "World pushed, but feedback filing was interrupted; run publish again to reconcile existing issues.",
      );
    }
    return `Published private world: https://github.com/${owner}/${name}`;
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
