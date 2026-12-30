import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { git, gitEnvironment } from "./git.mjs";
import { GitHubPublisher } from "./github.mjs";

class FeedbackRecoveryError extends Error {}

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
function rewrite(directory, remote, published, email) {
  const head = git(directory, ["rev-parse", "refs/heads/main"]).trim();
  if (remote) git(directory, ["merge-base", "--is-ancestor", remote, head]);
  const commits = git(directory, [
    "rev-list",
    "--reverse",
    "--topo-order",
    head,
    ...(published.length ? ["--not", ...published] : []),
  ])
    .trim()
    .split("\n")
    .filter(Boolean);
  const rewritten = new Map();
  for (const commit of commits) {
    const original = git(directory, ["cat-file", "commit", commit], { encoding: null });
    const split = original.indexOf(Buffer.from("\n\n"));
    // Latin-1 maps each opaque header byte one-to-one; the message never becomes a string.
    const headers = original
      .subarray(0, split)
      .toString("latin1")
      .replace(/^parent ([a-f0-9]+)$/gm, (_, parent) => `parent ${rewritten.get(parent) ?? parent}`)
      .replace(
        /^(author|committer) (.*) <world-author@users\.invalid> (.*)$/gm,
        (_, role, name, date) => `${role} ${name} <${email}> ${date}`,
      );
    const content = Buffer.concat([Buffer.from(headers, "latin1"), original.subarray(split)]);
    if (!content.equals(original) && /^gpgsig /m.test(headers))
      throw new Error(
        "Cannot rewrite a signed placeholder commit; replace its placeholder identity locally first.",
      );
    rewritten.set(
      commit,
      content.equals(original)
        ? commit
        : git(directory, ["hash-object", "-t", "commit", "-w", "--stdin"], {
            input: content,
          }).trim(),
    );
  }
  const next = rewritten.get(head) ?? head;
  if (next !== head) git(directory, ["update-ref", "refs/heads/main", next, head]);
}
// GitHub's issue body limit, in JavaScript string length.
const ISSUE_BODY_LIMIT = 65536;
/** One record's issue body; a long command history keeps its most recent commands that fit. */
function feedbackBody(name, record, screenshotDigest, digest) {
  const { screenshot, ...details } = record;
  const compose = (json, omission = "") =>
    `World feedback from ${name}\n\n${record.note}\n\n${json}${omission}\n\nScreenshot SHA-256: ${screenshotDigest}\nThe original PNG is retained in the local feedback record.\n\n<!-- clockgrove-feedback:v1:${digest} -->`;
  const complete = compose(JSON.stringify(details));
  if (complete.length <= ISSUE_BODY_LIMIT) return complete;
  const { pack, playerId, tick, position, nearest, commands } = record;
  const partial = (kept) => {
    const omitted = commands.length - kept;
    return compose(
      JSON.stringify({
        format: record.format,
        pack,
        playerId,
        tick,
        position,
        nearest,
        commands: kept ? commands.slice(-kept) : [],
      }),
      `\n\n${omitted} earlier command${omitted === 1 ? " was" : "s were"} left out to fit GitHub's issue size limit; the full record stays in the world's local feedback file ${name}.`,
    );
  };
  // Body length grows with each kept command, so the largest fitting count is a binary search.
  let low = 0;
  let high = commands.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (partial(middle).length <= ISSUE_BODY_LIMIT) low = middle;
    else high = middle - 1;
  }
  const body = partial(low);
  if (body.length <= ISSUE_BODY_LIMIT) return body;
  return compose(
    "",
    `The record's details are too large for a GitHub issue; the full record stays in the world's local feedback file ${name}.`,
  );
}
const isString = (value) => typeof value === "string";
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The game target's Feedback contract (templates/game-target/src/target.ts), checked in full. */
function validFeedback(record) {
  const { pack, nearest, screenshot } = record;
  return (
    isString(record.note) &&
    record.note.trim() !== "" &&
    record.note.length <= 4096 &&
    isObject(pack) &&
    isString(pack.id) &&
    isString(pack.version) &&
    isString(record.playerId) &&
    isString(record.tick) &&
    Array.isArray(record.position) &&
    record.position.every(isString) &&
    (nearest === null || (isObject(nearest) && isString(nearest.id) && isString(nearest.label))) &&
    isObject(screenshot) &&
    screenshot.mimeType === "image/png" &&
    isString(screenshot.base64) &&
    BASE64.test(screenshot.base64) &&
    Buffer.from(screenshot.base64, "base64").subarray(0, 8).equals(PNG_SIGNATURE) &&
    Array.isArray(record.commands) &&
    record.commands.length <= 256
  );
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
    if (!validFeedback(record)) throw new Error(`Invalid world-feedback/1 record: ${name}`);
    const serialized = JSON.stringify(record);
    const digest = createHash("sha256").update(serialized).digest("hex");
    const screenshotDigest = createHash("sha256")
      .update(Buffer.from(record.screenshot.base64, "base64"))
      .digest("hex");
    records.set(digest, {
      title: `World feedback: ${record.note.split("\n")[0].slice(0, 256 - "World feedback: ".length)}`,
      body: feedbackBody(name, record, screenshotDigest, digest),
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
      const allowed = [
        remote,
        `git@github.com:${owner}/${name}.git`,
        ...(services.remoteUrl ? [] : [`https://github.com/${owner}/${name}`]),
      ];
      if (urls.some((url) => !allowed.includes(url)))
        throw new Error("origin does not match --github; refusing to publish.");
    }
    const api = services.api ?? new GitHubPublisher(token);
    const lfsEndpoint = services.remoteUrl
      ? pathToFileURL(path.resolve(remote)).href
      : `${remote}/info/lfs`;
    // Origin's URL lists are multi-valued: an empty value first drops stored (e.g. SSH) entries.
    const settings = [
      ["credential.helper", ""],
      [
        "http.https://github.com/.extraheader",
        `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
      ],
      ["remote.origin.url", ""],
      ["remote.origin.url", remote],
      ["remote.origin.pushurl", ""],
      ["remote.origin.pushurl", remote],
      ["lfs.url", lfsEndpoint],
      ["lfs.pushurl", lfsEndpoint],
      ["remote.origin.lfsurl", lfsEndpoint],
      ["remote.origin.lfspushurl", lfsEndpoint],
      ["lfs.remote.autodetect", "false"],
      ["lfs.transfer.enablehrefrewrite", "false"],
      ["lfs.standalonetransferagent", services.remoteUrl ? "lfs-standalone-file" : ""],
    ];
    const env = {
      ...gitEnvironment(),
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: String(settings.length),
    };
    settings.forEach(([key, value], index) => {
      env[`GIT_CONFIG_KEY_${index}`] = key;
      env[`GIT_CONFIG_VALUE_${index}`] = value;
    });
    // A stored origin's URLs must resolve only to the override; a new origin gets it on creation.
    for (const query of hasOrigin ? [["--all"], ["--push", "--all"]] : [])
      if (
        git(directory, ["remote", "get-url", ...query, "origin"], { env })
          .trim()
          .includes("\n")
      )
        throw new Error(
          "Cannot override origin's stored URLs; publishing requires Git 2.46 or later.",
        );
    let user;
    let repository;
    try {
      user = await api.user();
      if (!Number.isSafeInteger(user.id) || user.id <= 0 || !/^[a-zA-Z0-9-]+$/u.test(user.login))
        throw new Error("Invalid authenticated GitHub identity.");
      repository = await api.repository(owner, name, user.login);
    } catch {
      throw new Error(
        "GitHub authentication or private repository setup failed; check your token and repository permissions.",
      );
    }
    const namespace = `refs/clockgrove-publish/${randomUUID()}/`;
    let remoteHead;
    const published = git(directory, [
      "for-each-ref",
      "--format=%(objectname)",
      "refs/clockgrove-published/",
    ])
      .trim()
      .split("\n")
      .filter(Boolean);
    try {
      git(
        directory,
        [
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          "--no-recurse-submodules",
          remote,
          `+refs/*:${namespace}*`,
        ],
        { env },
      );
      const refs = git(directory, ["for-each-ref", "--format=%(refname)", namespace])
        .trim()
        .split("\n")
        .filter(Boolean);
      for (const ref of refs) {
        try {
          const commit = git(directory, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
          published.push(commit);
          if (ref === `${namespace}heads/main`) remoteHead = commit;
        } catch {
          // Published blob/tree refs cannot contain a commit ancestor.
        }
      }
      rewrite(
        directory,
        remoteHead,
        published,
        `${user.id}+${user.login}@users.noreply.github.com`,
      );
    } finally {
      const refs = git(directory, ["for-each-ref", "--format=%(refname)", namespace])
        .trim()
        .split("\n")
        .filter(Boolean);
      for (const ref of refs) git(directory, ["update-ref", "-d", ref]);
    }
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
    // LFS resolves its transport from a named remote, including the standalone file adapter.
    git(directory, ["lfs", "push", "--all", "origin", "main"], { env });
    git(directory, ["push", "origin", "refs/heads/main:refs/heads/main"], { env });
    git(directory, [
      "update-ref",
      `refs/clockgrove-published/${repository.id}`,
      git(directory, ["rev-parse", "refs/heads/main"]).trim(),
    ]);
    try {
      const filed = await api.markers(owner, name);
      const receipt = path.join(metadata, "clockgrove-publish.json");
      let ledgers = {};
      try {
        ledgers = JSON.parse(await readFile(receipt, "utf8")).repositories;
        if (
          !ledgers ||
          typeof ledgers !== "object" ||
          Array.isArray(ledgers) ||
          Object.entries(ledgers).some(
            ([id, entries]) =>
              !/^[1-9][0-9]*$/u.test(id) ||
              !entries ||
              typeof entries !== "object" ||
              Array.isArray(entries) ||
              Object.entries(entries).some(
                ([key, value]) =>
                  !/^[a-f0-9]{64}$/u.test(key) ||
                  (value !== true && (!Number.isSafeInteger(value) || value <= 0)),
              ),
          )
        )
          throw new Error("Invalid publishing receipt.");
      } catch (error) {
        if (error.code !== "ENOENT")
          throw new FeedbackRecoveryError(
            `World pushed, but feedback filing was interrupted. Cannot read publishing receipt ${receipt}. Restore a valid backup or move the damaged receipt aside and run publish again to rebuild it from issue markers and remote claims.`,
          );
      }
      const receipts = (ledgers[repository.id] ??= {});
      for (const digest of filed) receipts[digest] ??= true;
      const save = async () => {
        await writeFile(
          `${receipt}.tmp`,
          `${JSON.stringify({ destination: { id: repository.id, fullName: repository.fullName }, repositories: ledgers }, null, 2)}\n`,
        );
        await rename(`${receipt}.tmp`, receipt);
      };
      await save();
      for (const [digest, record] of records) {
        if (Object.hasOwn(receipts, digest)) continue;
        const claim = `refs/clockgrove-feedback/${digest}`;
        const head = git(directory, ["rev-parse", "refs/heads/main"]).trim();
        const claimObject = (message) =>
          git(directory, ["hash-object", "-t", "tag", "-w", "--stdin"], {
            input: `object ${head}\ntype commit\ntag clockgrove-feedback-${digest}\ntagger ${user.login} <${user.id}+${user.login}@users.noreply.github.com> 0 +0000\n\n${message}\n`,
          }).trim();
        const object = claimObject(`pending ${randomUUID()}`);
        try {
          // A unique object prevents Git's up-to-date shortcut from bypassing the absent-ref lease.
          git(directory, ["push", `--force-with-lease=${claim}:`, "origin", `${object}:${claim}`], {
            env,
          });
        } catch {
          const fetched = `refs/clockgrove-claim/${randomUUID()}`;
          let tag;
          try {
            git(
              directory,
              ["fetch", "--no-tags", "--no-write-fetch-head", "origin", `${claim}:${fetched}`],
              { env },
            );
            tag = git(directory, ["cat-file", "tag", fetched]);
          } finally {
            git(directory, ["update-ref", "-d", fetched]);
          }
          const prefix = `\n\nclockgrove-feedback/1 ${repository.id} ${digest} `;
          const number = tag.includes(prefix) ? Number(tag.split(prefix)[1].trim()) : NaN;
          const reconciled = await api.markers(owner, name);
          if (!Number.isSafeInteger(number) || number <= 0) {
            if (!reconciled.has(digest))
              throw new FeedbackRecoveryError(
                `World pushed, but feedback filing was interrupted. Feedback claim ${claim} is pending. ` +
                  `After all publishers stop, the owner must check open and closed issues in ${owner}/${name}. ` +
                  `Restore <!-- clockgrove-feedback:v1:${digest} --> at the end of the existing issue, ` +
                  "or delete only that remote claim ref after confirming no issue was created. Then run publish again.",
              );
          }
          receipts[digest] = Number.isSafeInteger(number) && number > 0 ? number : true;
          await save();
          continue;
        }
        const issue = await api.feedback(owner, name, record.title, record.body);
        const completed = claimObject(`clockgrove-feedback/1 ${repository.id} ${digest} ${issue}`);
        git(
          directory,
          ["push", `--force-with-lease=${claim}:${object}`, "origin", `${completed}:${claim}`],
          { env },
        );
        receipts[digest] = issue;
        await save();
      }
    } catch (error) {
      if (error instanceof FeedbackRecoveryError) throw error;
      throw new Error(
        "World pushed, but feedback filing was interrupted; run publish again to reconcile existing issues.",
      );
    }
    return `Published private world: https://github.com/${owner}/${name}`;
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
