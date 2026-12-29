// test-tier: 1
// test-seconds: 60
// test-claim: Bellwater, the humming cave and the expedition world list their residents by name where
//   they live, each answers there from what it knows, by the author's words or a model given no
//   player's name, and the residents of a second private world know nothing of the first.
// test-reason: Private birth, looks, talk and residents' memories cross the Worker and PostgreSQL.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { writeHummingCave } from "../../../packages/simulator/test/fixtures/humming-cave.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { growersModel, serving } from "./wickerfold-world.js";

const root = join(import.meta.dirname, "../../..");
const lives = { kind: "inhabitant" };
const hermit = { ...lives, name: "hermit", article: "the" };
const went = "Where did you receive the tuning fork?";

it.each([
  {
    world: "bellwater",
    here: [
      { ...lives, id: "bellwater.tinker", name: "tinker", article: "the" },
      { ...hermit, id: "bellwater.hermit" },
    ],
    subject: "Where is the pearl stone?",
    answer:
      "Hear that low note? Take just the key and lantern up the stairs, past the ledge and gallery. Cross the span, carry the lit lantern through the kiln and melt the wax latch at the well for the pearl stone.",
    plain:
      "The tinker took my tuning fork for his choir. Listen by the seep and bring it back to me, will you?",
  },
  {
    world: "humming-cave",
    here: [{ ...hermit, id: "cave.hermit" }],
    subject: "Where is the stone?",
    answer: "In the seep. It hides from any light.",
    plain: "Put the stone on my shelf, and I'll sleep again.",
  },
  {
    world: "expedition",
    here: [{ ...lives, id: "cave.warden", name: "Odile", proper: true }],
    subject: "How long does the lantern burn?",
    answer: "Six minutes. Fill it again at the seep.",
    plain: "Mind your oil. The gallery takes the light from everyone.",
  },
])("meets the residents of $world", async ({ world, here, subject, answer, plain }) => {
  const work = await mkdtemp(join(tmpdir(), "living-residents-"));
  const finished: (() => unknown)[] = [() => rm(work, { recursive: true, force: true })];
  const pack =
    {
      bellwater: join(root, "examples/world-packs/bellwater"),
      expedition: join(root, "packages/simulator/test/fixtures/expedition"),
    }[world] ?? join(work, "pack");
  if (world === "humming-cave") await writeHummingCave(pack);
  const prompts: string[] = [];
  const model = await growersModel(
    (_asked, prompt) => {
      prompts.push(prompt);
      return { reply: [{ text: "Good day." }], command: null };
    },
    (stop) => finished.unshift(stop),
  );
  const worker = bundleLocalWorker(work);
  try {
    await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
      const { id } = here.at(-1)!;
      const playing = (gateway?: string) =>
        serving(fixture, worker, pack, join(work, "games"), gateway);
      const acting = (call: Parameters<Parameters<ReturnType<typeof playing>>[1]>[1]) => {
        const act = async (token: string, action: object) => {
          const { outcome } = (await call("play_act", { token, action })).value;
          expect(outcome, JSON.stringify([action, outcome])).toMatchObject({ status: "committed" });
          return outcome;
        };
        const ask = async (token: string, text: string) => {
          const { reply } = await act(token, { kind: "talk", personId: id, text });
          expect(reply.speaker).toEqual(here.at(-1));
          return reply.text;
        };
        return { act, ask };
      };
      const greeting = "Good morning to you.";
      const [first, second] = await playing(model.origin)("provision", async (_world, call) => {
        const { ask } = acting(call);
        const enter = async (name: string) => {
          const { token, look } = (await call("play_start", { name })).value;
          expect(look).toMatchObject({ residents: here, people: [] });
          expect(await ask(token, subject)).toBe(answer);
          return token as string;
        };
        const tokens = [await enter("Ada Quill"), await enter("Bo Reed")] as const;
        expect(prompts).toEqual([]);
        expect(await ask(tokens[0], greeting)).toBe("Good day.");
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain(greeting);
        expect(prompts[0]).not.toMatch(/Ada Quill|persona-guest-/u);
        return tokens;
      });
      // The same worlds, served again with no model.
      await playing()("resume", async (_world, call) => {
        const { act, ask } = acting(call);
        expect(await ask(first, greeting)).toBe(plain);
        if (world !== "bellwater") return;
        const thingId = "bellwater.fork";
        const walk = async (...exits: string[]) => {
          for (const exit of exits) await act(first, { kind: "go", exit });
        };
        await walk("mouth", "seep", "choir");
        await act(first, { kind: "carry", act: "pickup", thingId });
        await walk("seep", "mouth", "hut");
        await act(first, { kind: "carry", act: "give", thingId, toId: id });
        const received = "I received the tuning fork in the Sounding hut.";
        expect(await ask(first, went)).toContain(received);
        expect(await ask(second, went)).toBe(plain);
      });
    });
  } finally {
    for (const stop of finished) await stop();
  }
});
