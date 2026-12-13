#!/usr/bin/env node
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

const packageRoot = path.resolve(import.meta.dirname, "..");
try {
  const { values } = parseArgs({
    options: {
      harness: { type: "string" },
      directory: { type: "string", default: "." },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log("make-a-world-install --harness claude|codex|copilot [--directory <project>]");
  } else {
    const locations = {
      claude: ".clockgrove/make-a-world/plugin",
      codex: ".agents/skills/make-a-world",
      copilot: ".github/skills/make-a-world",
    };
    const location = locations[values.harness];
    if (!location) throw new Error("--harness must be claude, codex or copilot");
    const destination = path.resolve(values.directory, location);
    const plugin = path.join(packageRoot, "plugin");
    const source = values.harness === "claude" ? plugin : path.join(plugin, "skills/make-a-world");
    await readFile(path.join(plugin, "skills/make-a-world/SKILL.md"));
    await mkdir(path.dirname(destination), { recursive: true });
    // Exclusive creation preserves any existing installation or authored skill.
    await mkdir(destination);
    for (const name of await readdir(source))
      await cp(path.join(source, name), path.join(destination, name), {
        recursive: true,
        force: false,
        errorOnExist: true,
      });
    const skill =
      values.harness === "claude" ? path.join(destination, "skills/make-a-world") : destination;
    const commands = Object.fromEntries(
      ["create-clockgrove-world", "assetgrove", "assetgrove-prices", "clockgrove"].map((name) => [
        name,
        [
          process.execPath,
          path.join(
            packageRoot,
            "bin",
            name === "create-clockgrove-world" ? "cli.mjs" : `${name}.mjs`,
          ),
        ],
      ]),
    );
    await mkdir(path.join(skill, "references"), { recursive: true });
    await writeFile(
      path.join(skill, "references/installed-tools.json"),
      `${JSON.stringify(commands, null, 2)}\n`,
      { flag: "wx" },
    );
    console.log(
      JSON.stringify({
        harness: values.harness,
        destination,
        commands,
        ...(values.harness === "claude" ? { launch: ["claude", "--plugin-dir", destination] } : {}),
      }),
    );
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
