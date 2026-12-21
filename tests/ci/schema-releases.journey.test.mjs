import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { checkSchemaReleases } from "../../scripts/database/check-releases.mjs";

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
    const initial = { baseline: digest(`world.sql\0${original}`), upgrade: null };
    const writeUpgrade = async (sql) => {
      await writeFile(path.join(root, "db/migrations/1.sql"), sql);
      const entry = { baseline: digest(`world.sql\0${next}`), upgrade: digest(sql) };
      await writeFile(registry, JSON.stringify([initial, entry]));
    };
    await writeFile(schema, original);
    await writeFile(registry, JSON.stringify([initial]));
    release();
    await writeFile(schema, next);
    await expect(checkSchemaReleases(root)).rejects.toThrow(
      "db/schema changed without a matching upgrade in db/migrations/releases.json",
    );
    const upgrade = "ALTER TABLE world ADD COLUMN name text;\n";
    await writeUpgrade(`-- ${upgrade}/* pending */ ;`);
    await expect(checkSchemaReleases(root)).rejects.toThrow("empty upgrade db/migrations/1.sql");
    await writeUpgrade(`${upgrade}COMMIT;`);
    await expect(checkSchemaReleases(root)).rejects.toThrow(
      "transaction control in db/migrations/1.sql",
    );
    await writeUpgrade(upgrade);
    await checkSchemaReleases(root);
    release();
    await checkSchemaReleases(root);
    const stray = path.join(root, "db/migrations/notes.txt");
    await writeFile(stray, "stray file");
    await expect(checkSchemaReleases(root)).rejects.toThrow("unexpected files in db/migrations");
    await rm(stray);
    await checkSchemaReleases(root);
    const edited = `${upgrade}-- edited after release\n`;
    await writeFile(path.join(root, "db/migrations/1.sql"), edited);
    await expect(checkSchemaReleases(root)).rejects.toThrow("db/migrations/1.sql checksum changed");
    await writeUpgrade(edited);
    await expect(checkSchemaReleases(root)).rejects.toThrow("released schema history changed");
    git("add", "db");
    git("update-ref", "HEAD", git("commit-tree", git("write-tree"), "-p", "HEAD", "-m", "edit"));
    vi.stubEnv("CONTRACT_BASE_COMMIT", undefined);
    await expect(checkSchemaReleases(root)).rejects.toThrow("missing schema comparison base");
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
