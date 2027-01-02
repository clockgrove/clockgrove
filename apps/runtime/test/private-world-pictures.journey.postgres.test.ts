// test-tier: 1
// test-seconds: 45
// test-claim: In a private world a player's kept choice of pictures and sound, the photos they brought,
//  answered and deleted, and its replay are the same after a restart.
// test-reason: Two real dev:world runs on one database; the pictures and clips are the real command's.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { poster } from "./guest-shared-world.js";
import { lighthousePack } from "./media-world.js";
import { standInMedia } from "./player-media-stand-in.js";
import { recordedFactory } from "./recorded-factory.js";
import { serving } from "./wickerfold-world.js";

it("keeps a private world's pictures, sound and brought things through a restart", async ({
  onTestFinished,
}) => {
  const work = await mkdtemp(path.join(tmpdir(), "private-pictures-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const kinds = ["picture", "ambient_sound"];
  const pack = await lighthousePack({
    allowedMedia: kinds,
    guestMedia: kinds,
    bringing: {
      level: "full",
      photograph: { becomes: "a print", needsLight: false, perVisitor: 3, worldTotal: 3 },
    },
  });
  const recorded = recordedFactory({ clips: true }).factory;
  const { mediaFactory } = recorded;
  // Holds a clip back until the look it belongs to was answered without it.
  let late: PromiseWithResolvers<void> | undefined;
  const mediaCommand: typeof recorded.mediaCommand = async (verb, ...rest) => {
    if (verb === "sound") await late?.promise;
    return recorded.mediaCommand(verb, ...rest);
  };
  const { playerMedia } = standInMedia(() => "A harbour wall.");
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const free = { look: mediaFactory.look, files: mediaFactory.files };
    const serve = serving(
      fixture,
      bundleLocalWorker(work),
      pack,
      path.join(work, "games"),
      undefined,
      {},
      {},
      { mediaFactory: free, mediaCommand, playerMedia },
    );
    type Run = Parameters<Parameters<typeof serve>[1]>;
    let token = "";
    let scope = {};
    const look = async (call: Run[1]) => {
      const { value, content } = await call("play_look", { token, presents: "both" });
      late?.resolve();
      // A slow machine delivers a kind late. Ask for it until it is there, pictures first.
      for (let { clip } = value; clip; ) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const more = await call("play_look", { token, clip, presents: "both" });
        clip = more.value.clip;
        if (clip) continue;
        content.pop();
        content.splice(content[0]?.startsWith("Clip") ? 0 : content.length, 0, ...more.content);
      }
      // Each kind comes with its words first.
      expect(content).toEqual([
        expect.stringContaining("Picture description: "),
        undefined,
        expect.stringContaining("Clip transcript: "),
        undefined,
      ]);
      return value.look;
    };
    const replay = async (world: Run[0]) => {
      const journal = async (body = {}) =>
        (await (
          await poster(world.origin)(
            "/v1/runtime/journal",
            { schemaVersion: 1, ...scope, ...body },
            world.owner.credential,
          )
        ).json()) as { journalHead: string; replay?: object };
      const { journalHead } = await journal();
      const { replay } = await journal({ replayTo: journalHead });
      expect(replay).toMatchObject({ status: "replayed", matchesLive: true });
      return journalHead;
    };
    const { seen, head, gone } = await serve("provision", async (world, call) => {
      const start = (await call("play_start", {})).value;
      token = start.token;
      scope = { ...world.scope, ...start.world };
      expect((await call("play_look", { token, presents: "both" })).content).toEqual([]);
      await call("play_media", { token, pictures: true, sound: true });
      const { notice } = (await call("play_media", { token })).value;
      const bring = async () => {
        const upload = Buffer.from("a photo").toString("base64");
        const sent = { token, kind: "photo", agree: notice.version, upload };
        const { item } = (await call("play_media_send", sent)).value.upload;
        return act({ kind: "bring", item });
      };
      const act = async (action: object) => {
        const { outcome } = (await call("play_act", { token, action })).value;
        expect(outcome.status, JSON.stringify(outcome)).toBe("committed");
        return outcome;
      };
      const first = (await bring()).thingId;
      const second = (await bring()).thingId;
      await act({ kind: "write", target: second, text: "Home." });
      await act({ kind: "reply", target: first, with: second });
      await act({ kind: "play", target: first });
      const erased = await call("play_media_delete", { token, thingId: first });
      expect(erased.value).toMatchObject({ erased: true });
      // The erased print was there a moment ago. A late clip must still come, without it.
      late = Promise.withResolvers();
      const seen = await look(call);
      expect(seen.carried.map(({ id }: { id: string }) => id)).toEqual([second]);
      return { seen, head: await replay(world), gone: first };
    });
    await serve("resume", async (world, call) => {
      expect(await look(call)).toMatchObject({ carried: seen.carried, things: seen.things });
      expect(await replay(world)).toBe(head);
      const why = await call("play_why", { token, thing: gone });
      expect(JSON.stringify(why.value)).not.toContain("harbour wall");
    });
  });
});
