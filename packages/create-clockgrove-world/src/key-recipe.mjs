#!/usr/bin/env node
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { keyRecipe } from "@clockgrove/assetgrove/dist/keys.js";
import { loadSettings } from "@clockgrove/assetgrove/dist/settings.js";

const portable = process.argv.includes("--portable");
let settings;
let input = "";
if (portable) {
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
} else input = await readFile(path.resolve(".clockgrove/assetgrove-key-recipe.json"), "utf8");
let recipe = JSON.parse(input);
if (portable) {
  const scratch = await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), "assetgrove-recipe-"));
  try {
    const config = path.join(scratch, "config", "settings.json");
    const stateHome = path.join(scratch, "state");
    await mkdir(path.dirname(config));
    await writeFile(config, JSON.stringify({ format: "assetgrove-settings/2" }));
    settings = loadSettings({
      env: {
        ...process.env,
        ASSETGROVE_CONFIG: config,
        XDG_STATE_HOME: stateHome,
        LOCALAPPDATA: stateHome,
      },
    });
    const generated = keyRecipe(recipe.harness, settings, undefined, loadSettings().providers);
    recipe = {
      harness: generated.harness,
      steps: generated.steps.map((step) => ({
        id: step.id,
        status: "needs-person",
        detail: `${step.title}. ${step.text}`,
        ...(step.rules && { rules: step.rules }),
        ...(step.settings && { settings: step.settings }),
      })),
    };
    // Assetgrove 0.3.10 protects only configDir in Copilot; its separate ledger needs protection too.
    const copilot = recipe.steps.find((step) => step.id === "copilot-cli.deny-read");
    if (copilot) {
      copilot.detail += ` Also add ${settings.stateDir} to sandbox.userPolicy.filesystem.deniedPaths to protect the spend ledger.`;
      copilot.rules.sandboxDenyRead.push(settings.stateDir);
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
} else settings = loadSettings();
const plain = (directory) => directory.replaceAll("\\", "/").replace(/\/+$/u, "");
const pattern = (directory) => `//${plain(directory).replace(/^\/+/u, "")}/**`;
const replacements = [
  ...["configDir", "stateDir"].flatMap((name) => {
    const directory = settings[name];
    const token = `<${name}>`;
    return portable
      ? [
          [pattern(directory), `//${token}/**`],
          [plain(directory), token],
          [directory, token],
        ]
      : [
          [`//${token}/**`, pattern(directory)],
          [token, plain(directory)],
        ];
  }),
  ...(portable ? [] : [["<game>", process.cwd()]]),
].sort(([left], [right]) => right.length - left.length);
const substitute = (value) => {
  if (typeof value === "string") {
    for (const [from, to] of replacements) value = value.replaceAll(from, to);
    return value;
  }
  if (Array.isArray(value)) return value.map(substitute);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substitute(item)]));
  return value;
};
console.log(JSON.stringify(substitute(recipe), null, 2));
