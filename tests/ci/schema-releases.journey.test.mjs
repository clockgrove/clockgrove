import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { checkSchemaReleases } from "../../scripts/database/check-releases.mjs";
import { deepen } from "../../scripts/database/verify-releases.mjs";

const digest = (text) => createHash("sha256").update(text).digest("hex");

it("requires a forward upgrade and protects released SQL even when its checksum is rewritten", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "schema-releases-"));
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=release", "-c", "user.email=test@example.invalid", ...args],
      {
        cwd: root,
        encoding: "utf8",
      },
    ).trim();
  const release = () => {
    git("add", "db");
    const commit = git("commit-tree", git("write-tree"), "-m", "release");
    git("update-ref", "HEAD", commit);
    vi.stubEnv("CONTRACT_BASE_COMMIT", commit);
  };
  try {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("GIT_") || key === "PENDULUM_BASE_SHA") vi.stubEnv(key, undefined);
    }
    git("init", "--quiet");
    await mkdir(path.join(root, "db/schema"), { recursive: true });
    await mkdir(path.join(root, "db/migrations"));
    const schema = path.join(root, "db/schema/world.sql");
    const registry = path.join(root, "db/migrations/releases.json");
    const original = "CREATE TABLE world (id int);\n";
    const next = "CREATE TABLE world (id int, name text);\n";
    const first = "ALTER TABLE world ADD COLUMN age int;\n";
    const releases = [
      { baseline: "0".repeat(64), upgrade: null },
      { baseline: "1".repeat(64), upgrade: digest(first) },
    ];
    const minute = (ahead) =>
      new Date(Date.now() + ahead).toISOString().slice(0, 16).replace(/\D/gu, "");
    const name = `${minute(0)}-name-worlds.sql`;
    const file = (name) => path.join(root, "db/migrations", name);
    const writeUpgrade = (sql) => writeFile(file(name), sql);
    const refuses = (message) =>
      expect(checkSchemaReleases(root)).rejects.toThrow(message.replace("NAME", name));
    await writeFile(schema, original);
    await writeFile(file("1.sql"), first);
    await writeFile(registry, JSON.stringify(releases));
    release();
    await writeFile(schema, next);
    await refuses("db/schema changed without a new upgrade in db/migrations");
    const upgrade = "ALTER TABLE world ADD COLUMN name text;\n";
    await writeUpgrade(`-- ${upgrade}/* pending */ ;`);
    await refuses("empty upgrade db/migrations/NAME");
    await writeUpgrade(`${upgrade}COMMIT;`);
    await refuses("transaction control in db/migrations/NAME");
    await writeUpgrade(upgrade);
    await checkSchemaReleases(root);
    // Neither a number, which another pull request may take too, nor a name that runs after all others.
    for (const [stray, message] of [
      ["2.sql", "unexpected files in db/migrations: 2.sql"],
      ["202613010000-no-such-month.sql", "names no UTC time"],
      [`${minute(2 * 24 * 60 * 60 * 1000)}-later.sql`, "is named more than a day ahead"],
    ]) {
      await writeFile(file(stray), upgrade);
      await refuses(message);
      await rm(file(stray));
    }
    await writeFile(registry, JSON.stringify([...releases, releases[1]]));
    await refuses("released schema history changed: db/migrations/releases.json");
    await writeFile(registry, JSON.stringify(releases));
    release();
    await checkSchemaReleases(root);
    await writeFile(schema, original);
    await refuses("db/schema changed without a new upgrade in db/migrations");
    await writeFile(schema, next);
    await writeFile(file("1.sql"), `${first}-- edited after release\n`);
    await refuses("released schema history changed: db/migrations/1.sql");
    await writeFile(file("1.sql"), first);
    await rm(file(name));
    await refuses("released schema history changed: db/migrations/NAME");
    await writeUpgrade(`${upgrade}-- edited after release\n`);
    await refuses("released schema history changed: db/migrations/NAME");
    git("add", "db");
    git("update-ref", "HEAD", git("commit-tree", git("write-tree"), "-p", "HEAD", "-m", "edit"));
    vi.stubEnv("CONTRACT_BASE_COMMIT", undefined);
    await expect(checkSchemaReleases(root)).rejects.toThrow("missing schema comparison base");
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

it("waits to deepen a shallow checkout while another check deepens it", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "deepen-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  try {
    for (const key of Object.keys(process.env))
      if (key.startsWith("GIT_")) vi.stubEnv(key, undefined);
    git("init", "--quiet", "origin");
    const tree = git("-C", "origin", "write-tree");
    const as = ["-c", "user.name=main", "-c", "user.email=test@example.invalid"];
    let commit;
    for (const name of ["first", "second", "third"]) {
      const parent = commit ? ["-p", commit] : [];
      commit = git("-C", "origin", ...as, "commit-tree", tree, ...parent, "-m", name);
    }
    git("-C", "origin", "update-ref", "HEAD", commit);
    git("clone", "--quiet", "--depth=1", `file://${root}/origin`, "checkout");
    const checkout = path.join(root, "checkout");
    const lock = path.join(checkout, ".git/shallow.lock");
    await writeFile(lock, "");
    expect(() => deepen(checkout, commit, 2, 0)).toThrow("shallow.lock");
    spawn("sh", ["-c", 'sleep 0.3; rm "$1"', "sh", lock], { stdio: "ignore" });
    deepen(checkout, commit, 2);
    expect(git("-C", "checkout", "rev-list", "--count", "HEAD")).toBe("2");
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
