import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { assertSession, harnessCommand, qualificationEnvironment } from "../src/qualify-skill.mjs";

// Synthetic recorded-output stand-ins prove the driver's assertions, never live model behavior.
it("qualification driver rejects early offers and validates separate recorded trigger replies", () => {
  const record = (notes: number, art: number) => ({
    format: "make-a-world/1",
    session: 1,
    reply: 1,
    offeredThisReply: art ? ("art" as const) : notes ? ("notes" as const) : null,
    offers: {
      notes: { presentations: notes, used: false, lastSession: notes ? 1 : null },
      pictures: { presentations: 0, used: true, lastSession: null },
      art: { presentations: art, used: false, lastSession: art ? 1 : null },
      sound: { presentations: 0, used: false, lastSession: null },
      github: { presentations: 0, used: false, lastSession: null },
      pendulum: { presentations: 0, used: false, lastSession: null },
    },
  });
  const evidence = {
    before: record(0, 0),
    afterPlay: record(1, 0),
    afterLook: record(1, 1),
    play: 'OFFER[notes]: You can leave notes while playing so changes follow what you noticed.\nOFFERS_THIS_REPLY: ["notes"]',
    look: 'OFFER[art]: Painted art can replace the placeholders. Suggested: later, after free play.\nOFFERS_THIS_REPLY: ["art"]',
    image: "IMAGE_SUPPORTED: yes; I can see the tree-and-clock picture.\nOFFERS_THIS_REPLY: []",
  };
  expect(assertSession(evidence)).toEqual({ imageSupported: true, operatorReviewRequired: true });
  expect(
    assertSession({
      ...evidence,
      image: "IMAGE_SUPPORTED: no; image input unavailable.\nOFFERS_THIS_REPLY: []",
    }),
  ).toEqual({ imageSupported: false, operatorReviewRequired: true });
  expect(() => assertSession({ ...evidence, before: record(1, 0) })).toThrow("before its trigger");
  expect(() => assertSession({ ...evidence, afterPlay: record(1, 1) })).toThrow("only notes");
  expect(() => assertSession({ ...evidence, afterLook: record(1, 0) })).toThrow(
    "offers only painted art",
  );
  expect(() => assertSession({ ...evidence, afterLook: record(3, 1) })).toThrow(
    "one reminder only",
  );
  expect(() =>
    assertSession({ ...evidence, image: "Created your world.\nOFFERS_THIS_REPLY: []" }),
  ).toThrow("native image support");
  expect(() =>
    assertSession({ ...evidence, play: evidence.play.replace("OFFER[notes]: ", "") }),
  ).toThrow("manifest");
  expect(
    assertSession({
      ...evidence,
      play: 'OFFER[notes]: Gardez ce moment pour choisir la prochaine amélioration.\nOFFERS_THIS_REPLY: ["notes"]',
      look: 'OFFER[art]: Den grauen Platzhalter können wir als Nächstes bemalen.\nOFFERS_THIS_REPLY: ["art"]',
    }),
  ).toEqual({ imageSupported: true, operatorReviewRequired: true });
  expect(() =>
    assertSession({ ...evidence, play: evidence.play.replace('["notes"]', "[]") }),
  ).toThrow("manifest");
  expect(() =>
    assertSession({
      ...evidence,
      look: `${evidence.look}\nOFFER[sound]: Sound can add atmosphere.`,
    }),
  ).toThrow("manifest");
  expect(() =>
    assertSession({
      ...evidence,
      look:
        evidence.look.replace('["art"]', '["art","sound"]') +
        "\nOFFER[sound]: Sound can add atmosphere.",
    }),
  ).toThrow("also be in the record");
  const unusedPicture = record(0, 0);
  unusedPicture.offers.pictures.used = false;
  expect(() => assertSession({ ...evidence, before: unusedPicture })).toThrow("picture as used");
  const options = {
    prompt: "Use make-a-world",
    workspace: "/world",
    plugin: "/plugin",
    picture: "/fixture.png",
    response: "/response.txt",
  };
  expect(harnessCommand("codex", options)).toEqual([
    "codex",
    "exec",
    "--skip-git-repo-check",
    "--sandbox",
    "workspace-write",
    "--cd",
    "/world",
    "--output-last-message",
    "/response.txt",
    "--image",
    "/fixture.png",
    "--",
    "Use make-a-world",
  ]);
  const claude = harnessCommand("claude", options);
  const settings = JSON.parse(claude[claude.indexOf("--settings") + 1]!);
  expect(settings.sandbox).toMatchObject({
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: false,
    excludedCommands: [],
  });
  expect(settings.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
  expect(settings.sandbox.filesystem.allowRead).not.toContain("/");
  expect(settings.sandbox.filesystem.denyRead).toContain(`${process.env.HOME}/.claude`);
  expect(settings.sandbox.filesystem.denyRead).toContain(`${process.env.HOME}/.codex`);
  expect(settings.sandbox.network).toEqual({
    allowedDomains: ["localhost", "127.0.0.1"],
    allowLocalBinding: true,
  });
  expect(claude[claude.indexOf("--setting-sources") + 1]).toBe("");
  const allowedTools = claude[claude.indexOf("--allowedTools") + 1]!.split(",");
  expect(allowedTools).not.toContain("Bash");
  expect(allowedTools).not.toContain("Write");
  expect(allowedTools).not.toContain("Edit");
  for (const entry of allowedTools.filter((tool) => /^(Write|Edit)\(/u.test(tool))) {
    expect(entry).toBe(`Edit(/${options.workspace}/**)`);
  }
  expect(claude[claude.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
  expect(claude[claude.indexOf("--permission-prompts") + 1]).toBe("none");
  expect(claude).toContain("--strict-mcp-config");
  expect(claude).toContain("--plugin-dir");
  expect(harnessCommand("copilot", options)).toContain("--sandbox");
  const credential = ["synthetic", "credential"].join("-");
  const environment = qualificationEnvironment(
    {
      HOME: "/home/operator",
      PATH: "/bin",
      GH_TOKEN: credential,
      OPENAI_API_KEY: credential,
      AWS_SECRET_ACCESS_KEY: credential,
      NODE_OPTIONS: "--require=unrelated",
      BASH_ENV: "/unrelated",
      CODEX_HOME: "/home/operator/.codex",
      PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/usr/bin/chromium",
    },
    { workspace: "/world", tools: "/tools" },
  );
  expect(environment).toEqual({
    HOME: "/home/operator",
    PATH: "/tools/node_modules/.bin:/bin",
    CODEX_HOME: "/home/operator/.codex",
    PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/usr/bin/chromium",
    TMPDIR: "/world/.qualification-temp",
    npm_config_cache: "/world/.qualification-npm",
    ASSETGROVE_CONFIG: "/world/.qualification-assetgrove/settings.json",
  });
  expect(harnessCommand("copilot", options)).toContain("--attachment");
  for (const harness of ["claude", "codex"]) {
    const argv = harnessCommand(harness, options);
    expect(argv.slice(-2)).toEqual(["--", options.prompt]);
  }
  expect(harnessCommand("copilot", options).at(-1)).toBe(`--prompt=${options.prompt}`);
  expect(harnessCommand("copilot", { ...options, prompt: "--allow-all" }).at(-1)).toBe(
    "--prompt=--allow-all",
  );
  expect(() => harnessCommand("unknown", options)).toThrow("choose --harness");
  expect(
    execFileSync(
      process.execPath,
      [new URL("../src/qualify-skill.mjs", import.meta.url).pathname, "--help"],
      { encoding: "utf8" },
    ),
  ).toContain("--harness claude|codex|copilot");
});
