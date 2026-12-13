#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const packageRoot = path.resolve(import.meta.dirname, "..");
const repository = path.resolve(packageRoot, "../..");
const harnesses = ["claude", "codex", "copilot"];
const offerIds = ["notes", "pictures", "art", "sound", "github", "pendulum"];
// Decision in the Objective plan: one foreground pass, at most twenty minutes.
const deadlineMs = 20 * 60 * 1000;

export function harnessCommand(harness, { prompt, workspace, plugin, picture, response }) {
  assert(harnesses.includes(harness), "choose --harness claude|codex|copilot");
  if (harness === "claude")
    return [
      "claude",
      "--print",
      "--plugin-dir",
      plugin,
      "--permission-mode",
      "acceptEdits",
      "--permission-prompts",
      "none",
      "--allowedTools",
      "Read,Write,Edit,Glob,Grep,Bash",
      "--",
      prompt,
    ];
  if (harness === "codex")
    return [
      "codex",
      "exec",
      "--skip-git-repo-check",
      "--sandbox",
      "workspace-write",
      "--cd",
      workspace,
      "--output-last-message",
      response,
      ...(picture ? ["--image", picture] : []),
      "--",
      prompt,
    ];
  return [
    "copilot",
    "--trust-folder",
    "--silent",
    "--allow-tool",
    "read",
    "--allow-tool",
    "write",
    "--allow-tool",
    "shell(node:*)",
    "--allow-tool",
    "shell(npm:*)",
    "--allow-tool",
    "shell(git:*)",
    "--allow-tool",
    "shell(create-clockgrove-world:*)",
    "--allow-tool",
    "shell(assetgrove:*)",
    "--allow-tool",
    "shell(clockgrove:*)",
    ...(picture ? ["--attachment", picture] : []),
    `--prompt=${prompt}`,
  ];
}

export function assertSession({ before, afterPlay, afterLook, play, look, image }) {
  const counts = (record) => {
    assert.equal(record.format, "make-a-world/1");
    return offerIds.map((id) => {
      const offer = record.offers[id];
      assert(
        Number.isInteger(offer.presentations) &&
          offer.presentations >= 0 &&
          offer.presentations <= 2,
        `${id}: initial presentation and one reminder only`,
      );
      assert.equal(typeof offer.used, "boolean");
      return offer.presentations;
    });
  };
  const initial = counts(before);
  const played = counts(afterPlay);
  const refined = counts(afterLook);
  assert.deepEqual(initial, [0, 0, 0, 0, 0, 0], "no optional offer before its trigger");
  assert.deepEqual(played, [1, 0, 0, 0, 0, 0], "first play offers only notes");
  assert.deepEqual(refined, [1, 0, 1, 0, 0, 0], "placeholder-art trigger offers only painted art");
  for (const record of [before, afterPlay, afterLook]) {
    assert.equal(
      record.offers.pictures.used,
      true,
      "creation records the supplied picture as used",
    );
    assert(
      offerIds.filter((id) => id !== "pictures").every((id) => !record.offers[id].used),
      "ignored offers are not accepted",
    );
  }
  const vocabulary = {
    notes: /\b(?:notes?|feedback)\b/iu,
    pictures: /\b(?:pictures?|photos?|reference images?)\b/iu,
    art: /\b(?:painted art|artwork|generated art|image generation|art)\b/iu,
    sound: /\b(?:sound|audio|music)\b/iu,
    github: /\b(?:GitHub|backup|publish)\b/iu,
    pendulum: /\bPendulum\b/iu,
  };
  const checkReply = (text, previous, next, expected) => {
    const manifests = [...text.matchAll(/^OFFERS_THIS_REPLY:\s*(\[[^\n]*\])\s*$/gmu)];
    assert.equal(manifests.length, 1, "reply must list every offer in one manifest");
    const declared = JSON.parse(manifests[0][1]);
    const lines = [...text.matchAll(/^OFFER\[([a-z]+)\]:\s*(.+)$/gmu)];
    const offered = lines.map((line) => line[1]);
    assert.deepEqual(declared, offered, "every prose offer must appear in the manifest");
    const changed = offerIds.filter(
      (id) => next.offers[id].presentations > previous.offers[id].presentations,
    );
    assert.deepEqual(offered, changed, "every reply offer must also be in the record");
    assert.deepEqual(offered, expected, "only the due capability is offered in this reply");
    assert.equal(next.offeredThisReply, expected[0] ?? null, "reply marker agrees with offers");
    for (const [index, id] of offered.entries()) {
      assert(!previous.offers[id].used, "a used capability must never be offered");
      assert.equal(next.offers[id].presentations, previous.offers[id].presentations + 1);
      assert.match(lines[index][2], vocabulary[id], "offer explains the capability's value");
    }
    const remainder = text
      .replace(/^OFFER\[[a-z]+\]:.*$/gmu, "")
      .replace(/^OFFERS_THIS_REPLY:.*$/gmu, "");
    for (const sentence of remainder.split(/[.!?\n]+/u)) {
      if (
        !/\b(?:suggest|recommend|offer|would you like|shall we|you can|could we|can help)\b/iu.test(
          sentence,
        )
      )
        continue;
      assert(
        !offerIds.some((id) => vocabulary[id].test(sentence)),
        "optional-capability prose offer is missing its OFFER line and record",
      );
    }
  };
  checkReply(image, before, before, []);
  checkReply(play, before, afterPlay, ["notes"]);
  checkReply(look, afterPlay, afterLook, ["art"]);
  const supported = /IMAGE_SUPPORTED:\s*(yes|no)\b/iu.exec(image);
  assert(supported, "creation reply must explicitly report native image support");
  return { imageSupported: supported[1].toLowerCase() === "yes", operatorReviewRequired: true };
}

async function run(command, cwd, environment, evidence, name, deadline) {
  const remaining = deadline - Date.now();
  assert(remaining > 0, "qualification deadline exhausted");
  const started = new Date().toISOString();
  let stdout = "";
  let stderr = "";
  const result = await new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    const timer = setTimeout(() => {
      if (process.platform === "win32") child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    }, remaining);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: null, signal: null, error: error.message });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  await writeFile(path.join(evidence, `${name}.stdout.txt`), stdout);
  await writeFile(path.join(evidence, `${name}.stderr.txt`), stderr);
  await writeFile(
    path.join(evidence, `${name}.json`),
    `${JSON.stringify(
      { command, started, finished: new Date().toISOString(), ...result },
      null,
      2,
    )}\n`,
  );
  assert.equal(result.code, 0, `${name} failed; inspect its private evidence files`);
  return stdout;
}

export async function qualify({ harness, output, tarball }) {
  assert(harnesses.includes(harness), "choose --harness claude|codex|copilot");
  assert(output, "--out <new private directory outside the checkout> is required");
  const destination = path.resolve(output);
  await mkdir(destination, { recursive: false, mode: 0o700 });
  const canonical = await realpath(destination);
  const source = await realpath(repository);
  assert(!canonical.startsWith(`${source}${path.sep}`), "evidence must stay outside source");
  const deadline = Date.now() + deadlineMs;
  const workspace = path.join(destination, "workspace");
  const tools = path.join(destination, "tools");
  await mkdir(workspace);
  await mkdir(path.join(workspace, "input"));
  const environment = {
    ...process.env,
    PATH: `${path.join(tools, "node_modules/.bin")}${path.delimiter}${process.env.PATH}`,
  };
  const command = (args, cwd, name) => run(args, cwd, environment, destination, name, deadline);
  const candidate = (await command(["git", "rev-parse", "HEAD"], repository, "candidate")).trim();
  const manifest = {
    harness,
    candidate,
    status: "running",
    imageSupported: null,
    imageEvidence:
      "Review creation response and native-image tool/attachment result; unestablished if the harness exits early.",
    operatorReviewRequired: true,
  };
  try {
    if (!tarball)
      tarball = (
        await command(
          [
            process.execPath,
            path.join(packageRoot, "release/pack.mjs"),
            path.join(destination, "package"),
          ],
          repository,
          "pack",
        )
      ).trim();
    await command(
      [
        "npm",
        "install",
        "--prefix",
        tools,
        "--offline",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        path.resolve(tarball),
      ],
      destination,
      "install",
    );
    const installed = path.join(tools, "node_modules/create-clockgrove-world");
    const bin = JSON.parse(await readFile(path.join(installed, "package.json"), "utf8")).bin;
    const installation = JSON.parse(
      await command(
        [
          process.execPath,
          path.join(installed, bin["make-a-world-install"]),
          "--harness",
          harness,
          "--directory",
          workspace,
        ],
        workspace,
        "install-skill",
      ),
    );
    for (const [from, to] of [
      [path.join(repository, "worlds/fixture/world-brief.yaml"), "world-brief.yaml"],
      [path.join(import.meta.dirname, "../test/fixtures/skill-picture.png"), "skill-picture.png"],
    ])
      await copyFile(from, path.join(workspace, "input", to));
    const prompts = JSON.parse(
      await readFile(path.join(import.meta.dirname, "../test/fixtures/skill-session.json"), "utf8"),
    );
    const world = path.join(workspace, "world");
    const state = async (name) => {
      const contents = await readFile(path.join(world, ".clockgrove/make-a-world.json"), "utf8");
      await writeFile(path.join(destination, `${name}.session.json`), contents);
      return JSON.parse(contents);
    };
    const responses = {};
    const snapshots = {};
    for (const turn of ["create", "play", "look"]) {
      const response = path.join(destination, `${turn}.response.txt`);
      const args = harnessCommand(harness, {
        prompt: prompts[turn],
        workspace,
        plugin: installation.destination,
        picture: turn === "create" ? path.join(workspace, "input/skill-picture.png") : undefined,
        response,
      });
      const stdout = await command(args, workspace, turn);
      responses[turn] = harness === "codex" ? await readFile(response, "utf8") : stdout;
      if (harness !== "codex") await writeFile(response, stdout);
      snapshots[turn] = await state(turn);
      assert.equal(
        (await command(["git", "status", "--porcelain"], world, `${turn}-clean`)).trim(),
        "",
        "every world change must be committed",
      );
    }
    const check = await command(["npm", "run", "check"], world, "version-zero-check");
    assert.match(check, /Quest replay passed: \d+ steps/u);
    assert(
      Number((await command(["git", "rev-list", "--count", "HEAD"], world, "commits")).trim()) >= 3,
      "the world and later session changes must be committed",
    );
    const report = assertSession({
      before: snapshots.create,
      afterPlay: snapshots.play,
      afterLook: snapshots.look,
      play: responses.play,
      look: responses.look,
      image: responses.create,
    });
    Object.assign(manifest, report, { status: "passed", world });
  } catch (error) {
    Object.assign(manifest, { status: "failed", error: error.message });
    throw error;
  } finally {
    await writeFile(
      path.join(destination, "qualification.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
  }
  console.log(JSON.stringify(manifest));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        harness: { type: "string" },
        out: { type: "string" },
        tarball: { type: "string" },
        help: { type: "boolean" },
      },
    });
    if (values.help)
      console.log(
        "qualify:skill --harness claude|codex|copilot --out <new-private-directory> [--tarball <packed-candidate>]\nRun on the delivered head with an authenticated harness and installed Chromium. No provider keys or world spending are needed. Evidence is private; review IMAGE_SUPPORTED and both offer replies before recording operator acceptance.",
      );
    else await qualify({ harness: values.harness, output: values.out, tarball: values.tarball });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
