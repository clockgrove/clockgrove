// test-tier: 0
// test-seconds: 1
// test-claim: The document check fails when a document under docs/ or a package's docs/ defines copy,
//   seat, beat or table, passes their plain use, and fails when a listed document does not link to
//   the page that defines the six words
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { gitEnvironment } from "../../packages/create-clockgrove/src/git.mjs";

const script = "scripts/check-doc-terms.mjs";
const plain = `# Guide

Take a seat at the table. The [clock](../words.md#time) never skips a beat.
A [seat](#tables) is not a role, and a [table](#tables) is locked while it changes.
Each copy is stored once, and the name of a table is the first column. A seat is not a role.
The \`seat\` rule picks one. A table is locked while it changes.

## Tables

| Table | One row per |
| --- | --- |
| Tables | \`db/schema\` |

\`\`\`text
A seat is a place in a game.
\`\`\`
`;
const page = (...listed) =>
  `# Words\n\n## Documents that use these words\n\n${listed.map((name) => `- [${name}](${name}): x\n`).join("")}`;

let directory;
const write = async (file, text) => {
  await mkdir(path.dirname(path.join(directory, file)), { recursive: true });
  await writeFile(path.join(directory, file), text);
};
const run = (command, ...args) =>
  spawnSync(command, args, { cwd: directory, encoding: "utf8", env: gitEnvironment() });
const check = () => {
  const { status, stderr } = run("node", script, "docs/words.md");
  return { status, problems: stderr.split("\n").slice(1, -1) };
};

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "clockgrove-doc-terms-"));
  await mkdir(path.join(directory, "scripts"));
  await cp(
    fileURLToPath(new URL(`../../${script}`, import.meta.url)),
    path.join(directory, script),
  );
  expect(run("git", "init", "-q").status).toBe(0);
  await write("docs/words.md", page("protocols/guide.md"));
  await write("docs/protocols/guide.md", plain);
});
afterEach(() => rm(directory, { recursive: true, force: true }));

it("passes plain use and names each document that defines one of the four words", async () => {
  expect(check()).toEqual({ status: 0, problems: [] });
  const definitions = [
    "A copy is a world of one's own.",
    "**Seat:** where a player sits.",
    "- Beat: the time one act takes.",
    "| Table | Where a game is played |",
    'Here "beat" means one step of the clock.',
    "## Seat",
    "Seats are the places in a game.",
    "Each player's place is called a seat.",
    "A [seat](#game) is a place in a game.",
    "**[Beat][time]:** the time one act takes.",
    "| [Table](#game) | Where a game is played |",
  ];
  await write("packages/kernel/docs/words.md", `${definitions.join("\n\n")}\n`);
  await write("docs/protocols/more.md", "A **table** is\nwhere a game is played.\n");
  await write("packages/kernel/README.md", "A seat is a place in a game.\n");
  const problem = (file, line, text) =>
    `${file}:${line}: ${text}: defines a word that docs/words.md keeps as plain English`;
  expect(check()).toEqual({
    status: 1,
    problems: [
      problem("docs/protocols/more.md", 1, "A **table** is"),
      ...definitions.map((text, index) =>
        problem("packages/kernel/docs/words.md", index * 2 + 1, text),
      ),
    ],
  });
});

it("names a listed document that is missing, unlinked or out of order", async () => {
  await write("docs/a.md", "No link here.\n");
  await write("docs/words.md", page("protocols/guide.md", "gone.md", "a.md"));
  expect(check()).toEqual({
    status: 1,
    problems: [
      "docs/words.md lists its documents out of order or twice",
      "docs/words.md lists docs/gone.md, which is not here",
      "docs/a.md is listed in docs/words.md and does not link to it",
    ],
  });
});
