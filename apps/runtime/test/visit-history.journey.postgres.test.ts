// test-tier: 1
// test-seconds: 30
// test-claim: Recap and notebook page through repeated stays in hearing order across undo and a guest pass.
// test-reason: Exercises two place owners, real PostgreSQL undo and a new MCP client after Worker restart.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { packWith } from "./private-world-undo-fixture.js";
import { type Call, serving } from "./wickerfold-world.js";

async function check(call: Call, token: string, expected: string[]) {
  for (const tool of ["play_recap", "play_notebook"]) {
    const heard: string[] = [];
    const cursors = new Set<string>();
    let before: string | undefined;
    do {
      const { value, error } = await call(tool, { token, before });
      expect(error, value.error).toBe(false);
      expect(value.partial).toBeUndefined();
      const page: { said?: string; speech?: { text: string } }[] = value.entries ?? value.latest;
      heard.unshift(...page.flatMap((item) => item.said ?? item.speech?.text ?? []));
      before = value.earlier;
      if (before) {
        expect(cursors.has(before)).toBe(false);
        cursors.add(before);
      }
    } while (before);
    expect(heard, tool).toEqual(expected);
    expect(cursors.size).toBeGreaterThan(0);
  }
}

it("pages back through the hall, upper room and hall after undo and changing apps", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "visit-history-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const worker = bundleLocalWorker(directory);
  const pack = await packWith(
    path.resolve(import.meta.dirname, "../../../worlds/fixture"),
    directory,
    {
      clock: (policy) => {
        policy.time = "play";
      },
      visitors: (policy) => {
        policy.sharedGuests = true;
      },
      behavior: ({ policy }) => {
        policy.places = [
          { placeId: "town", spaces: ["beacon.hall", "beacon.store", "beacon.tower"] },
          { placeId: "upper", spaces: ["beacon.upper"] },
        ];
      },
    },
  );
  await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, path.join(directory, "games"));
    const words = Array.from({ length: 21 }, (_, i) => `First stay ${i}`);
    const pass = await serve("provision", async (_, call) => {
      const host = (await call("play_start", { entry: "invited" })).value;
      let speaker = host.token;
      const act = async (token: string, action: object) => {
        const { value } = await call("play_act", { token, action });
        expect(value.outcome, value.error).toMatchObject({ status: "committed" });
        return value.token ?? token;
      };
      const say = (text: string) => act(speaker, { kind: "say", text });
      const go = (token: string, exit: string) => act(token, { kind: "go", exit });
      await say("Before joining");
      let listener = (await call("play_join", { invitation: host.invitation })).value.token;
      for (const word of words) await say(word);
      await call("play_look", { token: listener });
      listener = await go(listener, "north");
      await say("Out of earshot");
      speaker = await go(speaker, "north");
      await say("Upstairs");
      words.push("Upstairs");
      await call("play_look", { token: listener });
      await check(call, listener, words);
      listener = await go(listener, "south");
      speaker = await go(speaker, "south");
      await say("Home again");
      words.push("Home again");
      await say("Taken back");
      await call("play_look", { token: listener });
      const { undoId } = (await call("play_undo", { token: speaker })).value.outcome;
      const agreed = await call("play_undo", { token: listener, undoId, answer: "agree" });
      expect(agreed.value.outcome).toMatchObject({ status: "committed" });
      await check(call, listener, words);
      return (await call("make_pass", { token: listener })).value.pass;
    });
    await serve("resume", async (_, call) => {
      const next = await call("use_pass", { pass, endOld: true });
      expect(next.error, next.value.error).toBe(false);
      await check(call, next.value.token, words);
    });
  });
});
