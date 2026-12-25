// test-tier: 0
// test-seconds: 7
// test-claim: Two branches of one commit that each add a made-up family's own words, its act of
//   shared_commons and a sentence of commons.md merge with no conflict; the merged tree keeps its
//   word budgets, and tells a guest's client both acts as each branch recorded its own
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { gitEnvironment } from "../../packages/create-clockgrove/src/git.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const COMMONS = "docs/protocols/mcp/guest-shared-play/commons.md";
const GUEST = "apps/runtime/src/guest-tools";
const RECORDED = "apps/runtime/test/goldens/guest-mcp-surface/tools/shared_commons";

/** What each branch adds; `beside` is what `commons.md` says just before its sentence. */
const features = [
  { id: "angling", act: "angle-cast", beside: "shared_commons {kind,...}", says: "Anglers cast." },
  { id: "weaving", act: "weave-cloth", beside: "players, score,", says: "Weavers may win too." },
];

/** What a client is told of `shared_commons`, and what is recorded of it. */
const TOLD = `
  const { guestTools } = await import("./${GUEST}/registry.ts");
  await import("./${GUEST}/shared-commons.ts");
  const { guestSurfaceGolden } = await import("./apps/runtime/test/guest-surface-golden.ts");
  const name = "shared_commons";
  let told;
  const registerTool = (_, { description, inputSchema }) => {
    const standard = inputSchema["~standard"].jsonSchema.input({ target: "draft-2020-12" });
    told = { description, properties: standard.properties };
  };
  guestTools.find(({ names }) => names.includes(name)).register({ server: { registerTool } });
  const { tools } = (await guestSurfaceGolden()).current["tools/list"];
  const { description, inputSchema } = tools.find((tool) => tool.name === name);
  console.log(JSON.stringify({ told, recorded: { description, properties: inputSchema.properties } }));
`;

it("merges two features that each add an act, its words and a sentence", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "clockgrove-features-"));
  const run = (command, args, env = {}) => {
    const { status, stdout, stderr } = spawnSync(command, args, {
      cwd: directory,
      encoding: "utf8",
      env: {
        ...gitEnvironment(),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        ...env,
      },
    });
    expect(status, stdout + stderr).toBe(0);
    return stdout.trim();
  };
  const git = (...args) =>
    run("git", ["-c", "user.name=Feature", "-c", "user.email=feature@example.invalid", ...args]);
  const edit = async (file, change) => {
    const at = path.join(directory, file);
    await writeFile(at, change(await readFile(at, "utf8")));
  };
  const add = async (file, text) => {
    await mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await writeFile(path.join(directory, file), text);
  };
  try {
    git("clone", "--quiet", "--shared", root, ".");
    const base = git("rev-parse", "HEAD");
    for (const { id, act, beside, says } of features) {
      git("checkout", "--quiet", "-b", id, base);
      await add(
        `apps/runtime/test/guest-shared-words/${id}.ts`,
        `import type { FamilyWords } from "../guest-word-case.js";

export const words: FamilyWords = { unreached: "A made-up family." };
`,
      );
      // Both ask for the same place: neither knows of the other.
      const part = { order: 60, description: `; or ${says}` };
      await add(
        `${GUEST}/families/${id}.ts`,
        `export const ${id}GuestFamily = {
  id: "${id}",
  commons: { ...${JSON.stringify(part)}, actions: { "${act}": { fields: ["${id}Id"] } } },
};
`,
      );
      await edit(`${GUEST}/families.ts`, (text) => {
        const [comment, ...lines] = text.trimEnd().split("\n");
        return `${[comment, ...[...lines, `export * from "./families/${id}.js";`].sort()].join("\n")}\n`;
      });
      const needed = { [`${id}Id`]: { type: "string", minLength: 1 } };
      const recorded = { ...part, kinds: [act], needed, optional: {} };
      await add(`${RECORDED}/${id}.json`, `${JSON.stringify(recorded, null, 2)}\n`);
      // The sentence ends its paragraph, and the budget line below makes room for it.
      await edit(COMMONS, (text) => {
        const end = text.indexOf("\n", text.indexOf(beside));
        return `${text.slice(0, end)} ${says}${text
          .slice(end)
          .replace(/\((\d+)\)/u, (_, words) => `(${Number(words) + says.split(" ").length})`)}`;
      });
      git("add", "--all");
      git("commit", "--quiet", "-m", id);
    }
    git("merge", "--quiet", "--no-ff", "-m", "merge", features[0].id);
    const text = await readFile(path.join(directory, COMMONS), "utf8");
    for (const { says } of features) expect(text).toContain(says);
    run("node", ["scripts/check-doc-budgets.mjs"], { CONTRACT_BASE_COMMIT: base });
    for (const modules of ["node_modules", "apps/runtime/node_modules"])
      await symlink(path.join(root, modules), path.join(directory, modules));
    const hooks = "./packages/simulator/cli/typescript-hooks.mjs";
    const { told, recorded } = JSON.parse(
      run("node", ["--import", hooks, "--input-type=module", "-e", TOLD]),
    );
    expect(told).toEqual(recorded);
    expect(told.properties.kind.enum.slice(-2)).toEqual(features.map(({ act }) => act));
    expect(told.description).toContain("; or Anglers cast.; or Weavers may win too.");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
