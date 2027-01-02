// test-tier: 1
// test-seconds: 35
// test-claim: Warm turns with a factory use the joined place read across settings and clocks.
// test-reason: Count real Worker PostgreSQL executions including media and owner RPCs.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { command } from "../../media-factory/src/command.js";
import { type LocalDatabaseFixture } from "../local/world.js";
import { buildWorker, startWorld } from "./guest-shared-world.js";
import { recordedFactory } from "./recorded-factory.js";
import { distantDatabase } from "./world-owner/database-distance.js";
import { type RoundTrip, wire } from "./world-owner/round-trips.js";

it.each(["town", "private", "own"])("counts factory turns in %s", async (mode) => {
  const work = await mkdtemp(join(tmpdir(), "media-reads-"));
  try {
    const worker = buildWorker(work, { inline: true });
    const executions: RoundTrip[] = [];
    // Hyperdrive accepts local connections. Put the distance on every SQL exchange,
    // including the first one, after the local session greeting (database runbook).
    const queries: RoundTrip[] = [];
    const held = Promise.withResolvers<void>();
    const writes: (() => void)[] = [];
    let pause = false;
    let paused: number | undefined;
    const distance = {
      beforeSend(connection: number, send: () => void) {
        if (
          pause &&
          queries.at(-1)?.connection === connection &&
          queries.at(-1)?.statement.includes("INSERT INTO clockgrove.turn_choices")
        ) {
          paused = connection;
          pause = false;
          held.resolve();
        }
        if (connection === paused) writes.push(send);
        else send();
      },
      delayMs: 0,
      sent: wire(queries, undefined, executions),
      distant: (id: number) => queries.some((q) => q.connection === id),
    };
    const logs: string[] = [];
    const {
      mediaFactory: { look, files },
    } = recordedFactory({ clips: true }).factory;
    await database.withDisposableDatabase(async (source: LocalDatabaseFixture) => {
      const fixture: LocalDatabaseFixture = {
        ...source,
        withLoopbackTransport(operation, options) {
          return source.withLoopbackTransport(async (port) => {
            const proxy = await distantDatabase(port, distance);
            try {
              return await operation(proxy.port);
            } finally {
              await proxy.close();
            }
          }, options);
        },
      };
      const kinds = ["picture", "ambient_sound"];
      const { call, close } = await startWorld(work, worker, true, undefined, {
        database: { fixture, mode: "provision", manualReactions: true, manualPlayHints: true },
        time: mode === "own" ? "own" : "play",
        steadyWeather: true,
        policy: { allowedMedia: kinds, guestMedia: kinds },
        mediaFactory: { look, files },
        mediaCommand: async (verb, input, options) => {
          options.ready?.();
          return command(verb, [input]);
        },
        spendCapMicrousd: 2000000,
        onRuntimeLog: (line) => {
          if (line.includes('"play_call"')) logs.push(line);
        },
      });
      try {
        const { token } = (await call(mode === "private" ? "play_start" : "play_join")).value;
        if (mode === "town") await call("play_join");
        await call("play_look", { token });
        for (const [pictures, sound] of [
          [true, false],
          [false, false],
          [false, true],
          [true, true],
        ] as const) {
          await call("play_media", { token, pictures, sound });
          const far = mode === "town" && pictures && !sound;
          // Warm the renderer too. Use the live-place measurement in private-start-wire.
          if (far) await call("play_look", { token, presents: "both" });
          for (let sample = 0; sample < (far ? 3 : 1); sample++) {
            for (const name of ["play_look", "play_act"]) {
              logs.length = executions.length = 0;
              distance.delayMs = far ? 20 : 0;
              const start = performance.now();
              const { value, content } = await call(name, {
                token,
                presents: "both",
                ...(name === "play_act" && { action: { kind: "listen" } }),
              });
              const ms = Math.round(performance.now() - start);
              distance.delayMs = 0;
              if (far) console.log(name, ms, "ms");
              expect(value.look.place.id).toBe("beacon.hall");
              if (name === "play_act") expect(value.outcome.status).toBe("committed");
              expect(content).toEqual([
                ...(name === "play_act" && pictures ? ["You listen but hear nothing."] : []),
                ...(pictures ? [expect.stringContaining("Picture description:"), undefined] : []),
                ...(sound ? [expect.stringContaining("Clip transcript:"), undefined] : []),
              ]);
              const sql = executions.map(({ statement }) => {
                if (statement.includes("clockgrove.read_partition_rows(")) return "load";
                if (statement.includes("clockgrove.check_caller(")) return "admit";
                if (statement.includes("clockgrove.commit_place_batch(")) return "save";
                if (statement.includes("clockgrove.look_hearing(")) return "look";
                if (statement.includes("INSERT INTO clockgrove.turn_choices")) return "remember";
                if (statement.includes("UPDATE clockgrove.turn_choices")) return "shown";
                if (statement.startsWith("SELECT set_config(")) return "authorize";
                if (statement.includes("clockgrove.shipped_media(")) return "bill";
                return statement.slice(0, 45);
              });
              // The view for the next picture is saved after the answer, so it may come at any time.
              // The same place statements as typed-acts. A delivered sound also records usage. With both,
              // the comparison moves on once the picture has arrived.
              expect
                .soft(sql.filter((name) => name !== "remember"))
                .toEqual([
                  "admit",
                  ...(name === "play_act" ? ["save"] : []),
                  "look",
                  ...(sound ? ["BEGIN", "authorize", "bill", "COMMIT"] : []),
                  ...(pictures && sound ? ["shown"] : []),
                ]);
              expect(logs).toHaveLength(1);
              expect.soft(JSON.parse(logs[0]!)).toMatchObject({
                tool: name,
                placeInMemory: true,
                placeLoaded: false,
                placeReads: [
                  { name: "commandContext", loaded: false },
                  ...(name === "play_act" ? [{ name: "commandContext", loaded: false }] : []),
                  { name: "look", loaded: false },
                  { name: "visitorTurn", loaded: false },
                ],
              });
            }
          }
        }
        if (mode === "town") {
          // Hold A's post-render write so B can finish even with one local renderer slot.
          await call("play_media", { token, pictures: true, sound: false });
          await call("play_join", { name: "Ada" });
          const picture = () => call("play_look", { token, presents: "pictures" });
          pause = true;
          const older = picture();
          await Promise.race([
            held.promise,
            older.then(() => {
              throw new Error("Missing history write");
            }),
          ]);
          try {
            await call("play_join", { name: "Bo" });
            expect((await picture()).content[0]).toContain("Bo");
          } finally {
            paused = undefined;
            for (const send of writes) send();
          }
          expect((await older).content[0]).not.toContain("Bo");
          const next = await picture();
          expect(next.content[0]).toContain("Since your last look: nothing changed.");
        }
      } finally {
        await close();
      }
    });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});
