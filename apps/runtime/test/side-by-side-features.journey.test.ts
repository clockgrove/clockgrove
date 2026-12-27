// test-tier: 0
// test-seconds: 7
// test-claim: Two branches of one commit that each add a made-up family's own words, its act of
//   the commons and edits to a play tool and its page merge with no conflict; the merged tree tells a
//   guest's client both acts as each branch recorded its own
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const PAGES = "docs/protocols/mcp/play";
const GUEST = "apps/runtime/src/guest-tools";
const RECORDED = "apps/runtime/test/goldens/guest-mcp-surface/tools";
/** The older tool and the one that plays any world: both take the families' acts. */
const TOOLS = ["shared_commons", "play_act"];

/** What each branch adds; `beside` is in the paragraph of the tool’s page its sentence ends. */
const features = [
  {
    id: "angling",
    tool: "act",
    source: "play-07-act.ts",
    phrase: "Unknown act.",
    act: "angle-cast",
    beside: "[whose a thing is]",
    says: "Anglers cast.",
  },
  {
    id: "weaving",
    tool: "games",
    source: "play-12-games.ts",
    phrase: "The games of this world",
    act: "weave-cloth",
    beside: "that the player's app ran",
    says: "Weavers may win too.",
  },
];

/** Prints what a client is told of each of `TOOLS`, and what is recorded of it. */
const TOLD = `
  const { guestTools } = await import("./${GUEST}/registry.ts");
  await import("./${GUEST}/index.ts");
  const { guestSurfaceGolden } = await import("./apps/runtime/test/guest-surface-golden.ts");
  const { tools } = (await guestSurfaceGolden()).current["tools/list"];
  let told;
  const registerTool = (_, { description, inputSchema }) => {
    const { input } = inputSchema["~standard"].jsonSchema;
    told = { description, properties: input({ target: "draft-2020-12" }).properties };
  };
  const both = ${JSON.stringify(TOOLS)}.map((tool) => {
    guestTools.find(({ names }) => names[0] === tool).register({ server: { registerTool } });
    const { description, inputSchema } = tools.find(({ name }) => name === tool);
    return [told, { description, properties: inputSchema.properties }];
  });
  console.log(JSON.stringify(both));
`;

it("merges two features that each add an act and its words and edit a play tool and its page", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "clockgrove-features-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  // A caller's own GIT_DIR (a hook's, say) must never point this at its repository.
  const own = { GIT_DIR: undefined, GIT_INDEX_FILE: undefined, GIT_WORK_TREE: undefined };
  const env = { ...process.env, ...own, GIT_CONFIG_GLOBAL: "/dev/null", CONTRACT_BASE_COMMIT: "" };
  const run = (command: string, ...args: string[]) => {
    const result = spawnSync(command, args, { cwd: directory, encoding: "utf8", env });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return result.stdout.trim();
  };
  const git = (...args: string[]) =>
    run("git", "-c", "user.name=Feature", "-c", "user.email=feature@example.invalid", ...args);
  /** Writes what `change` makes of a file, or of nothing. */
  const put = async (file: string, change: (text: string) => string) => {
    const at = path.join(directory, file);
    await mkdir(path.dirname(at), { recursive: true });
    await writeFile(at, change(await readFile(at, "utf8").catch(() => "")));
  };
  git("clone", "--quiet", "--shared", root, ".");
  env.CONTRACT_BASE_COMMIT = git("rev-parse", "HEAD");
  for (const { id, act, beside, says, tool, source, phrase } of features) {
    git("checkout", "--quiet", "-b", id, env.CONTRACT_BASE_COMMIT);
    const words = 'export const words = { unreached: "A made-up family." };\n';
    await put(`apps/runtime/test/guest-shared-words/${id}.ts`, () => words);
    // Both ask for the same place, after every family there is: neither knows of the other.
    const part = { order: 1000, description: `; or ${says}` };
    const commons = { ...part, actions: { [act]: { fields: [`${id}Id`] } } };
    const family = `export const ${id}GuestFamily = ${JSON.stringify({ id, commons })};\n`;
    await put(`${GUEST}/families/${id}.ts`, () => family);
    const needed = { [`${id}Id`]: { type: "string", minLength: 1 } };
    const recorded = { ...part, kinds: [act], needed, optional: {} };
    const properties = { kind: { type: "string", const: act }, ...needed };
    const schema = { type: "object", properties, required: ["kind", `${id}Id`] };
    const played = { ...part, acts: [{ ...schema, additionalProperties: false }] };
    for (const [tool, said] of [recorded, played].entries())
      await put(
        `${RECORDED}/${TOOLS[tool]}/${id}.json`,
        () => `${JSON.stringify(said, null, 2)}\n`,
      );
    // The sentence ends its paragraph.
    await put(`${GUEST}/${source}`, (text) => text.replace(phrase, `${says} ${phrase}`));
    await put(`${PAGES}/play_${tool}.md`, (text) => {
      expect(text).toContain(beside);
      const end = text.indexOf("\n", text.indexOf(beside));
      return `${text.slice(0, end)} ${says}${text.slice(end)}`;
    });
    git("add", "--all");
    git("commit", "--quiet", "-m", id);
  }
  git("merge", "--quiet", "--no-ff", "-m", "merge", features[0]!.id);
  for (const { tool, source, says } of features) {
    for (const file of [`${GUEST}/${source}`, `${PAGES}/play_${tool}.md`])
      expect(await readFile(path.join(directory, file), "utf8")).toContain(says);
  }
  for (const modules of ["node_modules", "apps/runtime/node_modules"])
    await symlink(path.join(root, modules), path.join(directory, modules));
  const hooks = "./packages/simulator/cli/typescript-hooks.mjs";
  const both = JSON.parse(run("node", "--import", hooks, "--input-type=module", "-e", TOLD));
  for (const [told, recorded] of both) {
    expect(told).toEqual(recorded);
    expect(told.description).toContain("; or Anglers cast.; or Weavers may win too.");
  }
  const acts = features.map(({ act }) => act);
  const [[shared], [played]] = both;
  expect(shared.properties.kind.enum.slice(-2)).toEqual(acts);
  const kinds = played.properties.action.oneOf.map(({ properties }: any) => properties.kind.const);
  expect(kinds.filter((kind: string) => acts.includes(kind))).toEqual(acts);
});
