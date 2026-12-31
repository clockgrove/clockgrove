// test-tier: 1
// test-reason: Builds and seeds a world after merging two local Git branches.
// test-seconds: 2
// test-claim: Independent additions merge, author edits build deterministically, and only built bytes are pinned.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, cp, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import {
  invoke,
  packBuild,
  packTest,
  REPO_ROOT,
  tamperArtifact,
  temporaryDirectory,
} from "./helpers.js";

it("merges adjacent additions and edits, pins only built bytes and names inventory faults", async () => {
  const scratch = await temporaryDirectory();
  onTestFinished(scratch.dispose);
  const cwd = join(scratch.path, "pack");
  await cp(join(REPO_ROOT, "worlds/fixture"), cwd, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Pack Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } },
    );
  const manifest = join(cwd, "manifest.json");
  const original = await readFile(manifest, "utf8");
  expect(original).not.toMatch(/"sha256"|"expectedSeedProjectionHash"/u);
  expect(original).toBe(JSON.stringify(JSON.parse(original), null, 2) + "\n");
  git("init", "-q", "-b", "base");
  git("add", ".");
  git("commit", "-qm", "base");
  const add = async (branch: string, edited: string) => {
    git("checkout", "-qb", branch, "base");
    const id = "beacon." + branch;
    const path = join(cwd, "resources/traits", branch + ".json");
    await writeFile(path, JSON.stringify({ id, version: 1, components: {}, traits: [] }));
    await writeFile(path + ".entry.json", JSON.stringify({ field: "traits", id, version: 1 }));
    const file = join(cwd, "resources", edited);
    if (branch === "aa")
      await writeFile(file, (await readFile(file, "utf8")).replace('"measured"', '"gentle"'));
    else await appendFile(file, " ");
    git("add", ".");
    git("commit", "-qm", branch);
  };
  await add("aa", "actors/master.json");
  await add("ab", "traits/needs.json");
  git("merge", "--no-edit", "aa");
  const build = async (name: string) => {
    const path = join(scratch.path, name);
    const { envelope } = await packBuild(cwd, path);
    expect(envelope.refusal).toBeNull();
    return readFile(path);
  };
  const bytes = await build("merged");
  expect(await readFile(manifest, "utf8")).toBe(original);
  const document = JSON.parse(original);
  document.actors.reverse();
  await writeFile(manifest, JSON.stringify(Object.fromEntries(Object.entries(document).reverse())));
  expect((await build("reordered")).equals(bytes)).toBe(true);
  const changed = join(scratch.path, "changed");
  await writeFile(
    changed,
    tamperArtifact(bytes, ({ source }) => {
      const pinned = JSON.parse(Buffer.from(source.manifest, "base64").toString());
      expect(pinned.expectedSeedProjectionHash).toMatch(/^[a-f0-9]{64}$/u);
      expect(pinned.expectedSeedProjectionHash).not.toBe(
        "4e846cb1aa479ebb74187edc9cdef902edb1e58b91097cfe3b0463a7e2b4d180",
      );
      const entries = Object.values(pinned)
        .flat()
        .filter(
          (entry): entry is { path: string; sha256: string } =>
            typeof entry === "object" && entry !== null && "path" in entry,
        );
      expect(entries).toHaveLength(Object.keys(source.resources).length);
      for (const { path, sha256 } of entries)
        expect(sha256).toBe(
          createHash("sha256").update(Buffer.from(source.resources[path]!, "base64")).digest("hex"),
        );
      expect(pinned.traits.map((entry: { id: string }) => entry.id)).toEqual([
        "beacon.aa",
        "beacon.ab",
        "beacon.needs",
      ]);
      source.resources["traits/aa.json"] = Buffer.from("changed").toString("base64");
    }),
  );
  const tested = await packTest(changed);
  expect(tested.run.exitCode).toBe(1);
  expect(JSON.stringify(tested.envelope)).toContain("traits/aa.json");
  const check = async () => (await invoke(["pack", "validate", "--pack", cwd])).envelope.refusal;
  const path = join(cwd, "resources/traits/ab.json");
  await unlink(path);
  expect(await check()).toMatchObject({
    code: "MISSING_RESOURCE",
    message: expect.stringContaining("traits/ab.json"),
  });
  await unlink(path + ".entry.json");
  await writeFile(path, "{}");
  expect(await check()).toMatchObject({
    code: "UNREFERENCED_RESOURCE",
    path: 'resources["traits/ab.json"]',
  });
});
