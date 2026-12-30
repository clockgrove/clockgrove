// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 15
// test-claim: Private cave games isolate inventories and replay live choices under the spend cap
//   asking characters by the visitor's name, and the packed client decodes daylight, lantern and
//   dark, all of it played on /v1/private-games.
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { bundleLocalWorker, type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { call } from "./private-game-http.js";

const run = promisify(execFile);

// Played under Node beside the packed client, so the light is decoded by what `@clockgrove/client` publishes.
const lightPlayer = `
import { decodePrivateGameLight } from "@clockgrove/client";
const origin = process.argv[2];
async function call(path, token, body) {
  const response = await fetch(origin + "/v1/private-games" + path, {
    method: body ? "POST" : "GET",
    ...(token ? { headers: { authorization: "Bearer " + token } } : {}),
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (response.status !== 200) throw new Error(path + " answered " + response.status);
  return response.json();
}
const seen = (answer) => ({ place: answer.look.name, light: decodePrivateGameLight(answer.light) });
const start = await call("", undefined, {});
const id = start.answer.gameId;
const hut = seen(start.answer);
const refused = [];
const lantern = "bellwater.lantern";
for (const action of [
  { kind: "pickup", objectId: lantern },
  { kind: "pickup", objectId: "bellwater.key" },
  ...["mouth", "stairs", "ledge", "gallery", "span"].map((exit) => ({ kind: "move", exit })),
  { kind: "light", target: lantern },
  { kind: "move", exit: "kiln" },
]) {
  if ((await call("/" + id + "/act", start.token, action)).refusal) refused.push(action.kind);
}
const carried = seen(await call("/" + id, start.token));
const out = await call("/" + id + "/act", start.token, { kind: "extinguish", target: lantern });
if (out.refusal) refused.push("extinguish");
console.log(JSON.stringify({ hut, carried, dark: seen(out), refused }));
`;

it("isolates private caves and asks their characters by the visitor's name across restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cave-world-"));
  try {
    const workerScript = await bundleLocalWorker(directory);
    const build = join(import.meta.dirname, "../../../packages/client/release/pack.mjs");
    const { stdout: packed } = await run(process.execPath, [build, join(directory, "out")]);
    const installed = join(directory, "node_modules/@clockgrove/client");
    await mkdir(installed, { recursive: true });
    const tarball = packed.trim().split("\n").at(-1) ?? "";
    await run("tar", ["-xzf", tarball, "--strip-components=1", "-C", installed]);
    const player = join(directory, "light.mjs");
    await writeFile(player, lightPlayer);
    const store = join(directory, "state");
    const pack = join(import.meta.dirname, "../../../packages/simulator/test/fixtures/cave-engine");
    async function install(
      play: (world: LocalWorldReady) => Promise<void>,
      gatewayOrigin?: string,
      privateGameOwnerConversation?: boolean,
    ) {
      const stop = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<LocalWorldReady>();
      const running = runLocalWorld(
        {
          pack,
          workerScript,
          ...(privateGameOwnerConversation === false ? { privateGameOwnerConversation } : {}),
          // Loopback tariff (spend.ts): 50 per token, reserve 1,024 after two one-token replies.
          ...(gatewayOrigin ? { gatewayOrigin, spendCapMicrousd: 50 * (1024 + 2) } : {}),
          privateGameDirectory: store,
          port: 0,
          sessionMs: 5 * 60_000, // Same local session as private-game-http.ts.
        },
        ready.resolve,
        stop.promise,
        gatewayOrigin ? crypto.randomUUID() : "",
      );
      try {
        await play(
          await Promise.race([
            ready.promise,
            running.then(() => {
              throw new Error("Stopped before ready");
            }),
          ]),
        );
      } finally {
        stop.resolve();
        await running;
      }
    }
    let live: string[] = [];
    let rejected: string[] = [];
    const prompts: string[] = [];
    const gateway = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      prompts.push(body);
      const trust = body.includes("hermit.trust");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          answers: {
            q: {
              type: "choice",
              choice: rejected.length ? "invented" : trust ? "trust" : "pass",
              probabilities: trust ? { trust: 1, doubt: 0 } : { exchange_0: 0, pass: 1 },
            },
          },
          usage: { inputTokens: 10, outputTokens: 1 },
        }),
      );
    });
    try {
      gateway.listen(0, "127.0.0.1");
      await once(gateway, "listening");
      const address = gateway.address();
      if (!address || typeof address === "string") throw new Error("missing gateway port");
      await install(async ({ origin, owner }) => {
        const start = await call(origin, "", undefined, {});
        live = [start.answer.gameId, start.token];
        const talked = await call(origin, `/${live[0]}/act`, live[1], {
          kind: "talk",
          characterId: "bellwater.hermit",
        });
        expect(talked.speech[0].text).toMatch(/^I trust you[.]/);
        // The player hears only what acted in the hut; the owner reads every choice by id.
        expect(talked.explanations).toEqual(["The hermit trusts you."]);
        expect(
          (await call(origin, `/${live[0]}/why?decisions=2`, owner.credential)).explanations,
        ).toEqual([
          "bellwater.hermit (Model choice): Trust Visitor 1. The fork is missing.",
          "bellwater.tinker walked to bellwater.gallery, the next stop on his patrol.",
          "bellwater.tinker (Model choice): Leave everything in place.",
        ]);
        expect(prompts.join("")).not.toContain(start.answer.guestId);
        expect(prompts[0]).toContain("The visitor who acted: Visitor 1.");
        expect(prompts.join("")).not.toContain(live[1]);
        const second = await call(origin, "", undefined, {});
        rejected = [second.answer.gameId, second.token];
        const invalid = await call(origin, `/${rejected[0]}/act`, rejected[1], { kind: "wait" });
        // The exchange happens in the gallery, out of the waiting player's sight.
        expect(invalid).not.toHaveProperty("explanations");
        const decided = async (gameId: string) =>
          (await call(origin, `/${gameId}/why?decisions=2`, owner.credential)).explanations;
        expect((await decided(rejected[0]!))[1]).toBe(
          "bellwater.tinker (Invalid choice, using the fallback): Take the tide bell (ring) to the Choir of cups and leave the pin in the Casting gallery.",
        );
        expect(JSON.stringify(invalid)).not.toContain("invented");
        const other = await call(origin, "", undefined, {});
        await call(origin, `/${other.answer.gameId}/act`, other.token, { kind: "wait" });
        expect((await decided(other.answer.gameId))[1]).toMatch(
          /^bellwater[.]tinker [(]Model unavailable, using the fallback[)]: Take the tide bell/u,
        );
        // A committed action ID is refused before the chooser asks again: the first wait of a
        // fresh game meets the tinker's choice, and its retry asks no one.
        const spend = async () =>
          (await (
            await fetch(`${origin}/v1/runtime/spend`, {
              headers: { authorization: `Bearer ${owner.credential}` },
            })
          ).json()) as { spentMicrousd: number; refusedCalls: number };
        const fresh = await call(origin, "", undefined, {});
        const retried = `/${fresh.answer.gameId}/act?actionId=${crypto.randomUUID()}`;
        await call(origin, retried, fresh.token, { kind: "wait" });
        expect(await call(origin, retried, fresh.token, { kind: "wait" }, 409)).toEqual({
          error: "duplicate-action",
        });
        expect(await spend()).toMatchObject({ spentMicrousd: 150, refusedCalls: 2 });
        expect(prompts).toHaveLength(3);
        // A malformed action ID is refused before any character is asked.
        expect(
          await call(
            origin,
            `/${fresh.answer.gameId}/act?actionId=bad`,
            fresh.token,
            {
              kind: "wait",
            },
            400,
          ),
        ).toEqual({ error: "invalid-action-id" });
        expect(prompts).toHaveLength(3);
      }, `http://127.0.0.1:${address.port}`);
    } finally {
      gateway.close();
    }
    let guest: string;
    await install(
      async ({ origin, owner }) => {
        // The talk is the game's second journal entry, after its start.
        const resumed = await call(origin, `/${live[0]}/why?decisions=2`, live[1]);
        expect(resumed.explanations).toEqual(["The hermit trusts you."]);
        const operator = await call(origin, `/${live[0]}/why?decisions=2`, owner.credential);
        expect(operator.explanations[2]).toBe(
          "bellwater.tinker (Model choice): Leave everything in place.",
        );
        // Nothing acted in the waiting player's room, so they have no reasons to read.
        await call(origin, `/${rejected[0]}/why?decisions=2`, rejected[1], undefined, 404);
        expect(
          (await call(origin, `/${rejected[0]}/why?decisions=2`, owner.credential)).explanations[1],
        ).toBe(
          "bellwater.tinker (Invalid choice, using the fallback): Take the tide bell (ring) to the Choir of cups and leave the pin in the Casting gallery.",
        );
        const start = await call(origin, "", undefined, {});
        guest = start.token;
        const id = start.answer.gameId;
        expect(start.answer.narrator).toEqual({
          defaultId: "documentary",
          voices: [
            {
              id: "documentary",
              style:
                "Formal British documentary commentary. Keep a measured pace and a dry wit. Let understatement do the work.",
            },
            { id: "plain", style: "Use short, direct sentences and everyday words." },
          ],
        });
        const other = await call(origin, "", undefined, {});
        const lantern = { kind: "pickup", objectId: "bellwater.lantern" };
        await call(origin, `/${id}/act`, guest, lantern);
        expect((await call(origin, `/${id}`, guest)).inventory).toMatchObject([
          { id: "bellwater.lantern" },
        ]);
        const otherId = other.answer.gameId;
        expect((await call(origin, `/${otherId}`, other.token)).inventory).toEqual([]);
        expect(await call(origin, `/${otherId}/act`, other.token, lantern)).not.toHaveProperty(
          "refusal",
        );

        // A refused turn wakes a waiting reader, which waits on to its own deadline.
        const after = (await call(origin, `/${id}/journal`, guest)).journal.length;
        const began = Date.now();
        const quiet = call(origin, `/${id}/perceptions?after=${after}&waitMs=1500`, guest);
        await new Promise((resolve) => setTimeout(resolve, 100));
        const unknown = { kind: "talk", characterId: "bellwater.nobody" };
        expect((await call(origin, `/${id}/act`, guest, unknown)).refusal.code).toBe(
          "unknown-character",
        );
        expect((await quiet).perceptions).toEqual([]);
        expect(Date.now() - began).toBeGreaterThanOrEqual(1400);

        // An owner without conversation access never reads the player's own words.
        const words = { kind: "say", text: "My secret plan." };
        expect((await call(origin, `/${id}/act`, guest, words)).speech[0].text).toBe(
          "My secret plan.",
        );
        const heard = await call(origin, `/${id}/perceptions?after=${after}`, guest);
        expect(heard.perceptions[0].perception.text).toBe("My secret plan.");
        const inspected = await call(origin, `/${id}/perceptions?after=${after}`, owner.credential);
        expect(inspected.perceptions[0].perception).toMatchObject({
          kind: "speech",
          speaker: { kind: "visitor" },
          text: "redacted",
        });
        const journal = await call(origin, `/${id}/journal`, owner.credential);
        expect(JSON.stringify(journal)).not.toContain("secret");
        const recap = await call(origin, `/${id}/recap`, guest);
        expect(JSON.stringify(recap)).toContain("My secret plan.");

        // The packed client decodes the cave's daylight, lantern and dark from its answers.
        const { stdout } = await run(process.execPath, [player, origin], { cwd: directory });
        expect(JSON.parse(stdout)).toEqual({
          hut: { place: "Sounding hut", light: "daylight" },
          carried: { place: "Drowned kiln", light: "lantern" },
          dark: { place: "Drowned kiln", light: "dark" },
          refused: [],
        });
      },
      undefined,
      false,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
