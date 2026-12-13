import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import { assertSession, harnessCommand } from "../src/qualify-skill.mjs";

// Synthetic recorded-output stand-ins prove the driver's assertions, never live model behavior.
it("qualification driver rejects early offers and validates separate recorded trigger replies", () => {
  const record = (notes: number, pictures: number) => ({
    format: "make-a-world/1",
    session: 1,
    reply: 1,
    offeredThisReply: null,
    offers: {
      notes: { presentations: notes, used: false, lastSession: notes ? 1 : null },
      pictures: { presentations: pictures, used: false, lastSession: pictures ? 1 : null },
      art: { presentations: 0, used: false, lastSession: null },
      sound: { presentations: 0, used: false, lastSession: null },
      github: { presentations: 0, used: false, lastSession: null },
      pendulum: { presentations: 0, used: false, lastSession: null },
    },
  });
  const evidence = {
    before: record(0, 0),
    afterPlay: record(1, 0),
    afterLook: record(1, 1),
    play: "You can leave notes while playing so your next changes stay close to what you noticed.",
    look: "Pictures can guide the look locally. Would you like to add one? Suggested: yes, for a clearer direction.",
    image: "IMAGE_SUPPORTED: yes; I can see the tree-and-clock picture.",
  };
  expect(assertSession(evidence)).toEqual({ imageSupported: true, operatorReviewRequired: true });
  expect(
    assertSession({ ...evidence, image: "IMAGE_SUPPORTED: no; image input unavailable." }),
  ).toEqual({ imageSupported: false, operatorReviewRequired: true });
  expect(() => assertSession({ ...evidence, before: record(1, 0) })).toThrow("before its trigger");
  expect(() => assertSession({ ...evidence, afterPlay: record(1, 1) })).toThrow("only notes");
  expect(() => assertSession({ ...evidence, afterLook: record(1, 0) })).toThrow("offers pictures");
  expect(() => assertSession({ ...evidence, afterLook: record(3, 1) })).toThrow(
    "one reminder only",
  );
  expect(() => assertSession({ ...evidence, image: "Created your world." })).toThrow(
    "native image support",
  );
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
  expect(harnessCommand("claude", options)).toContain("--plugin-dir");
  expect(harnessCommand("copilot", options)).toContain("--attachment");
  expect(() => harnessCommand("unknown", options)).toThrow("choose --harness");
  expect(
    execFileSync(
      process.execPath,
      [new URL("../src/qualify-skill.mjs", import.meta.url).pathname, "--help"],
      { encoding: "utf8" },
    ),
  ).toContain("--harness claude|codex|copilot");
});
