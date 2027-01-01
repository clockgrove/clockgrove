// test-tier: 1
// test-seconds: 60
// test-claim: Recap and notebook page through repeated stays in hearing order across undo and a guest pass.
// test-reason: Exercises two place owners, real PostgreSQL undo and a new MCP client after Worker restart.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { guestScope, poster } from "./guest-shared-world.js";
import { packWith } from "./private-world-undo-fixture.js";
import { type Call, serving } from "./wickerfold-world.js";

async function check(call: Call, token: string, expected: string[]) {
  for (const tool of ["play_recap", "play_notebook"]) {
    const heard: string[] = [];
    const cursors = new Set<string>();
    let before: string | undefined;
    do {
      const { value, error } = await call(tool, { token, before });
      expect(error, tool + " " + value.error).toBe(false);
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
    if (tool === "play_notebook") expect(cursors.size).toBeGreaterThan(0);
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
        const hall = policy.spaces.find(({ id }: { id: string }) => id === "beacon.hall");
        hall.dark = true;
        hall.exits.find(({ name }: { name: string }) => name === "north").lit = true;
        policy.entities.find(({ id }: { id: string }) => id === "beacon.lamp").light = {
          flame: true,
          heat: true,
        };
      },
      behavior: ({ policy }) => {
        policy.places = [
          { placeId: "town", spaces: ["beacon.hall", "beacon.store", "beacon.tower"] },
          { placeId: "upper", spaces: ["beacon.upper"] },
        ];
      },
    },
    { facts: [{ subject: "beacon.hall", fact: "sky", value: "covered", status: "confirmed" }] },
  );
  await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, path.join(directory, "games"));
    const words = ["First stay"];
    const pass = await serve("provision", async ({ origin }, call) => {
      const host = (await call("play_start", { entry: "invited" })).value;
      let speaker = host.token;
      const act = async (token: string, action: object) => {
        const { value } = await call("play_act", { token, action });
        expect(value.outcome, value.error).toMatchObject({ status: "committed" });
        return value.token ?? token;
      };
      const say = (text: string) => act(speaker, { kind: "say", text });
      const go = (token: string, exit: string) => act(token, { kind: "go", exit });
      await act(speaker, { kind: "light", target: "beacon.lamp" });
      await say("Before joining");
      let listener = (await call("play_join", { invitation: host.invitation })).value.token;
      for (const word of words) await say(word);
      await call("play_look", { token: listener });
      listener = await go(listener, "north");
      await act(speaker, { kind: "extinguish", target: "beacon.lamp" });
      await say("Out of earshot");
      speaker = await go(speaker, "north");
      await say("Upstairs");
      words.push("Upstairs");
      await call("play_look", { token: listener });
      await check(call, listener, words);
      const scope = await guestScope(origin, listener);
      const page = async (before?: string) => {
        const response = await poster(origin)(
          "/v1/runtime/visitors/state",
          { version: 1, ...scope, latest: 1, before },
          listener,
        );
        expect(response.status).toBe(200);
        return (
          (await response.json()) as {
            news: {
              items: { speech?: { text: string }; eventIds: string[] }[];
              earlier?: string;
            };
          }
        ).news;
      };
      let current = await page();
      expect(current.earlier).toBeDefined();
      while (current.earlier) {
        const next = await page(current.earlier);
        if (next.earlier) expect(Number(next.earlier)).toBeLessThan(Number(current.earlier));
        current = next;
      }
      expect(current.items).toMatchObject([{ speech: { text: "First stay" } }]);
      const past = await call("play_recap", { token: listener, at: current.items[0]!.eventIds[0] });
      expect(past.value.look?.place.id).toBe("beacon.hall");
      listener = await go(listener, "south");
      speaker = await go(speaker, "south");
      await say("Home again");
      words.push("Home again");
      await say("Taken back");
      await call("play_look", { token: listener });
      const undo = (await call("play_undo", { token: speaker })).value.outcome;
      const result = undo.undoId
        ? (await call("play_undo", { token: listener, undoId: undo.undoId, answer: "agree" })).value
            .outcome
        : undo;
      expect(result).toMatchObject({ status: "committed", undone: { acts: 1 } });
      return (await call("make_pass", { token: listener })).value.pass;
    });
    await serve("resume", async (_, call) => {
      const next = await call("use_pass", { pass, endOld: true });
      expect(next.error, next.value.error).toBe(false);
      await check(call, next.value.token, words);
      const notebook = await call("play_notebook", { token: next.value.token });
      expect(notebook.value.entries).toContainEqual(
        expect.objectContaining({
          text: expect.stringMatching(/^You come into Darkness\./u),
          about: expect.arrayContaining([
            { kind: "place", id: "beacon.hall", name: "Lighthouse hall" },
          ]),
        }),
      );
    });
  });
});
