import { once } from "node:events";
import { mkdtempDisposableSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { decodePrivateGameLight } from "../../../packages/client/src/index.js";
import { openCaveGames } from "../local/cave-games.js";
import { createTestIssuer } from "../local/test-issuer.js";
import { bundleLocalWorker, type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { localWorldSource, privateGameDefinition } from "../local/world-pack.js";
import { call } from "./private-game-http.js";

it("isolates private caves and journals one signed-in winner of a shared treasure race across restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cave-world-"));
  try {
    const workerScript = await bundleLocalWorker(directory);
    const store = join(directory, "state");
    const pack = join(import.meta.dirname, "../../../examples/world-packs/bellwater");
    async function install(
      caveMode: "private" | "shared",
      play: (world: LocalWorldReady) => Promise<void>,
      gatewayOrigin?: string,
    ) {
      const stop = Promise.withResolvers<void>();
      const ready = Promise.withResolvers<LocalWorldReady>();
      const running = runLocalWorld(
        {
          pack,
          caveMode,
          workerScript,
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
    let live = "";
    let rejected = "";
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
              choice: rejected ? "invented" : trust ? "trust" : "pass",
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
      await install(
        "private",
        async ({ origin, owner }) => {
          const start = await call(origin, "/cave", undefined, {});
          live = start.token;
          const { result, why } = await call(origin, "/cave/act", live, { command: "talk" });
          expect(result.record.message).toMatch(/^I trust you[.]/);
          expect(result.record.decisions).toMatchObject([
            { pointId: "hermit.trust", modelChoice: "trust", choice: "trust" },
            {
              pointId: "tinker.collect",
              options: [{ key: "exchange_0" }, { key: "pass" }],
              modelChoice: "pass",
              choice: "pass",
            },
          ]);
          expect(why[2]).toBe("bellwater.tinker (Model choice): Leave everything in place.");
          expect(prompts.join("")).not.toContain(start.actor);
          expect(prompts.join("")).not.toContain(live);
          rejected = (await call(origin, "/cave", undefined, {})).token;
          const invalid = await call(origin, "/cave/act", rejected, { command: "wait" });
          expect(invalid.result.record.decisions).toMatchObject([
            { status: "invalid", modelChoice: null, choice: "exchange_0" },
          ]);
          expect(JSON.stringify(invalid.result.record)).not.toContain("invented");
          const other = await call(origin, "/cave", undefined, {});
          const fallback = await call(origin, "/cave/act", other.token, { command: "wait" });
          expect(fallback.result.record.decisions).toMatchObject([
            { status: "unavailable", choice: "exchange_0" },
          ]);
          const status = await fetch(`${origin}/v1/runtime/spend`, {
            headers: { authorization: `Bearer ${owner.credential}` },
          });
          expect(await status.json()).toMatchObject({ spentMicrousd: 150, refusedCalls: 1 });
          expect(prompts).toHaveLength(3);
        },
        `http://127.0.0.1:${address.port}`,
      );
    } finally {
      gateway.close();
    }
    let guest: string;
    await install("private", async ({ origin }) => {
      const resumed = await call(origin, "/cave?why=1", live);
      expect(resumed.why[2]).toBe("bellwater.tinker (Model choice): Leave everything in place.");
      expect((await call(origin, "/cave?why=1", rejected)).why[1]).toBe(
        "bellwater.tinker (Invalid choice, using the fallback): Take bellwater.bell (ring) to bellwater.choir and leave bellwater.pin in bellwater.gallery.",
      );
      const start = await call(origin, "/cave", undefined, {});
      guest = start.token;
      expect(start.narrator).toEqual({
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
      expect(start.view).not.toHaveProperty("narrator");
      const other = await call(origin, "/cave", undefined, {});
      await call(origin, "/cave/act", guest, { command: "take lantern" });
      expect((await call(origin, "/cave", guest)).view.inventory).toEqual(["lantern"]);
      expect((await call(origin, "/cave", other.token)).view.inventory).toEqual([]);
      expect(
        (await call(origin, "/cave/act", other.token, { command: "take lantern" })).result.ok,
      ).toBe(true);
      const lit = await call(origin, "/cave", undefined, {});
      expect(decodePrivateGameLight(lit.view.light)).toBe("daylight");
      for (const command of [
        "take lantern",
        "take key",
        "go mouth",
        "go stairs",
        "go ledge",
        "go gallery",
        "go span",
        "light",
        "go kiln",
      ]) {
        expect((await call(origin, "/cave/act", lit.token, { command })).result.ok).toBe(true);
      }
      expect((await call(origin, "/cave", lit.token)).view).toMatchObject({
        place: "bellwater.kiln",
        light: "lantern",
      });
      const dark = await call(origin, "/cave/act", lit.token, { command: "extinguish" });
      expect(dark.result.ok).toBe(true);
      expect(dark.view.place).toBe("bellwater.kiln");
      expect(decodePrivateGameLight(dark.view.light)).toBe("dark");
    });
    let winner = "";
    await install("shared", async ({ origin, owner, player }) => {
      await call(origin, "/cave", undefined, {}, 401);
      await call(origin, "/cave", guest, {}, 401);
      await call(origin, "/cave/journal", owner.credential, undefined, 404);
      const people = [owner.credential, player.credential];
      for (const token of people) {
        await call(origin, "/cave", token, {});
        for (const command of ["go mouth", "go seep", "go choir"])
          expect((await call(origin, "/cave/act", token, { command })).result.ok).toBe(true);
      }
      expect((await call(origin, "/cave?why=1", player.credential)).why).toEqual([]);
      expect((await call(origin, "/cave?why=1", owner.credential)).why[1]).toContain("Models off");
      await call(
        origin,
        "/cave/act",
        player.credential,
        { command: "take tide bell", actor: "principal-runtime" },
        400,
      );
      const race = await Promise.all(
        people.map((token) => call(origin, "/cave/act", token, { command: "take tide bell" })),
      );
      expect(race.map((r) => r.result.ok).sort()).toEqual([false, true]);
      winner = race[0].result.ok ? "principal-runtime" : "principal-player";
    });
    await install("shared", async ({ origin, player }) => {
      const { view } = await call(origin, "/cave", player.credential);
      expect(view.place).toBe("bellwater.choir");
      expect(view.inventory).toEqual(winner === "principal-player" ? ["tide bell"] : []);
    });
    const [scope] = await readdir(store);
    if (!scope) throw new Error("missing cave installation");
    using db = new DatabaseSync(join(store, scope, "caves.sqlite"), { readOnly: true });
    const row = db.prepare("SELECT journal FROM caves WHERE board = 'shared'").get();
    const journal = JSON.parse(String(row?.journal));
    expect(journal.map((r: { actor: string; command: string }) => [r.actor, r.command])).toEqual([
      ["principal-runtime", "go mouth"],
      ["principal-runtime", "go seep"],
      ["principal-runtime", "go choir"],
      ["principal-player", "go mouth"],
      ["principal-player", "go seep"],
      ["principal-player", "go choir"],
      [winner, "take tide bell"],
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("denies a live turn and a queued read when shared membership lapses during the choice", async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), "cave-revocation-"));
  const source = await localWorldSource(
    join(import.meta.dirname, "../../../examples/world-packs/bellwater"),
  );
  const issuer = await createTestIssuer();
  const games = openCaveGames({
    mode: "shared",
    directory: directory.path,
    definition: (await privateGameDefinition(source))!.definition,
    now: Date.now,
    issuers: [issuer.setting],
    keys: {},
  });
  try {
    const choosing = Promise.withResolvers<void>();
    const admitted = Promise.withResolvers<void>();
    let active = true;
    let waiting = false;
    const handle = games.bind(
      async () => decodeOpaqueId("identity-runtime", "ExternalIdentityId"),
      async () => {
        if (waiting) admitted.resolve();
        return active ? "principal-runtime" : undefined;
      },
      () => async () => {
        choosing.resolve();
        await admitted.promise;
        return null;
      },
    );
    const headers = { authorization: `Bearer ${await issuer.mint("visitor")}` };
    const root = "http://localhost/v1/private-games/cave";
    expect((await handle(new Request(root, { method: "POST", headers }))).status).toBe(200);
    const turn = handle(
      new Request(`${root}/act`, {
        method: "POST",
        headers,
        body: JSON.stringify({ command: "wait" }),
      }),
    );
    await choosing.promise;
    waiting = true;
    const read = handle(new Request(root, { headers }));
    await admitted.promise;
    active = false;
    expect((await turn).status).toBe(403);
    expect((await read).status).toBe(403);
    active = true;
    expect(await (await handle(new Request(root, { headers }))).json()).toMatchObject({ why: [] });
  } finally {
    games.close();
  }
});
