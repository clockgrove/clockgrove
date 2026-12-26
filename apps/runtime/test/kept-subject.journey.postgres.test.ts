// test-tier: 1
// test-seconds: 30
// test-claim: Undo keeps an authored closure through restart and journal replay until the player brings the truth.
// test-reason: Requires a private world, its journal and a second owner session.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { packWith, undoing } from "./private-world-undo-fixture.js";
import { type Call, serving, wickerfold } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

const talk = async (call: Call, token: string, text: string) => {
  const { outcome } = (await call("shared_talk", { token, personId: "wick.bettany", text })).value;
  expect(outcome).toHaveProperty("reply.text");
  return outcome.reply.text;
};

it("keeps the subject closed through undo, resume and replay", async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "kept-subject-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const worker = bundleLocalWorker(directory);
  const pack = await packWith(wickerfold, directory, {
    behavior: ({ policy }) => {
      policy.stances = {
        schemaVersion: 1,
        subjects: [
          {
            id: "bed",
            undo: "kept",
            asked: ["the bed"],
            facts: [
              {
                id: "dig",
                claims: [
                  { id: "dug", says: "She dug it.", heard: ["you dug it"], true: true },
                  { id: "found", says: "She found it so.", heard: ["you found it dug"] },
                ],
              },
            ],
          },
        ],
        characters: [
          {
            actorId: "wick.bettany",
            believes: ["dug"],
            subjects: [
              {
                subject: "bed",
                stance: "tell",
                tell: { says: "I dug it.", claims: ["dug"] },
                closed: { says: "We are done with that.", claims: [] },
              },
            ],
          },
        ],
      };
    },
  });
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, path.join(directory, "games"));
    const mine = await serve("provision", async (world, call) => {
      const { start, undo } = undoing(world, call, truthOf(fixture));
      const player = await start();
      expect(await talk(call, player.token, "What about the bed?")).toBe("I dug it.");
      expect(await talk(call, player.token, "What about the bed?")).toBe("I dug it.");
      expect(await talk(call, player.token, "I say you found it dug.")).toBe(
        "We are done with that.",
      );
      const receipt = {
        text: "Taken back. Kept all the same: the subject “the bed” stays closed.",
        undone: { kept: ["the subject “the bed” stays closed"] },
      };
      expect(await undo(player)).toMatchObject(receipt);
      expect(await talk(call, player.token, "What about the bed?")).toBe("We are done with that.");
      expect(await talk(call, player.token, "You dug it.")).toBe("I dug it.");
      // Take back the truth and the question, leaving the kept closure at restart.
      expect(await undo(player)).toMatchObject({ undone: { kept: [] } });
      expect(await undo(player)).toMatchObject({ undone: { kept: [] } });
      return { player, receipt };
    });
    await serve("resume", async (world, call) => {
      const { owner, undo, command } = undoing(world, call, truthOf(fixture));
      const { player, receipt } = mine;
      const request = { schemaVersion: 1, ...player.scope };
      const checkReplay = async () => {
        const { journalHead } = await owner("journal", request);
        const { replay } = await owner("journal", { ...request, replayTo: journalHead });
        expect(replay).toMatchObject({ status: "replayed", matchesLive: true });
      };
      await checkReplay();
      // The next undo reaches past the bluff to the second question.
      expect(await undo(player)).toMatchObject(receipt);
      await checkReplay();
      // Take back the first question over HTTP to inspect the event behind the guest text.
      await command(player.scope, player, "visitor.commons", { action: { kind: "undo" } });
      await checkReplay();
    });
  });
});
