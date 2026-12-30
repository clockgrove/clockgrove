// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: World policy guides the check and only the sender can appeal a refused recording.
import { expect, it } from "vitest";
import { mediaWorld } from "./media-world.js";
import { standInMedia } from "./player-media-stand-in.js";

it("checks files under world rules and accepts an appeal from the sender", async () => {
  const words = "A wet coat hangs beside iron stairs.";
  const uploads = standInMedia((kind) => (kind === "photo" ? words : "Mill. Noon."));
  const bringing = {
    level: "full",
    recording: { becomes: "a cassette", needsPlayer: true, perVisitor: 3, worldTotal: 40 },
    photograph: { becomes: "a print", needsLight: true, perVisitor: 3, worldTotal: 40 },
    filters: { hate: true, badLanguage: { words: ["drat", "Blast it"] } },
  };
  await mediaWorld(uploads, bringing, async ({ live, sql, media, send, cleanup }) => {
    const address = async (path: string) => {
      const response = await fetch(live.origin + path);
      return [response.status, await response.text()];
    };
    expect(await address("/media-desk/")).toEqual(await address("/unknown-address/"));
    const { principalId, credential } = live.player;
    const kept = () =>
      sql(
        "SELECT concat_ws('|',item_id,principal_id,kind,state,words) FROM clockgrove.media_items ORDER BY recorded_at",
      );
    const { notice } = (await media(credential, "status")).body as { notice: { version: string } };
    await media(credential, "consent", { agree: notice.version });

    const answer = await send(credential, "a photo");
    expect(answer.status).toBe(200);
    const { uploadId, item } = answer.body.upload as { uploadId: string; item: string };
    expect(uploads.intakes[0]?.policy).toEqual({
      judge: { model: "recorded", input: 1, output: 2 },
      limitMicrousd: 10,
      limitCalls: 5,
      kind: "photo",
      keep: "file",
      mode: "open",
      filters: { violence: false, hate: true, words: ["drat", "Blast it"] },
    });
    expect(answer.body).toEqual({
      upload: { uploadId, kind: "photo", state: "passed", item },
      words,
      kept: "file",
    });
    expect(await kept()).toBe(`${item}|${principalId}|photo|kept|${words}`);

    expect(uploads.files.get(item)?.bytes.toString()).toBe("a photo");
    const file = (bearer: string) => media(bearer, "file", { item, presents: "pictures" });
    expect(await file(credential)).toMatchObject({
      status: 403,
      body: { error: "media_file_refused" },
    });
    expect((await file("none")).status).toBe(401);
    const link = new URL("/v1/runtime/media/link", live.origin);
    expect((await fetch(link, { method: "POST" })).status).toBe(404);

    const erased = { status: 200, body: { erased: true } };
    expect(await media(credential, "erase", { item })).toEqual(erased);
    await cleanup();
    expect(uploads.erased).toEqual([item]);
    expect(await kept()).toBe(`${item}|${principalId}|photo|erased`);
    expect((await file(credential)).status).toBe(404);
    expect((await media(credential, "erase", { item })).status).toBe(404);
    for (const [category, reason] of [
      ["photos-off", "Photos can't be accepted right now, so nothing was kept."],
      ["busy", "Too many files are being checked right now. Please try again in a little while."],
      ["timeout", "Checking this file took too long, so it was deleted and nothing was kept."],
      ["check-failed", "This file couldn't be checked, so it was deleted and nothing was kept."],
    ] as const) {
      uploads.state.refuses = { category, reason };
      const { upload } = (await send(credential, "a photo")).body as {
        upload: { uploadId: string };
      };
      expect(upload).toMatchObject({ state: "unchecked", outcome: category, reason });
      const { uploads: recent } = (await media(credential, "status")).body as {
        uploads: unknown[];
      };
      expect(recent[0]).toEqual(upload);
      const { uploadId } = upload;
      expect((await media(credential, "collect", { uploadId })).body).toEqual({ upload });
    }
    uploads.state.refuses = undefined;

    uploads.state.refuses = { category: "words" };
    const refused = await send(credential, "memo", { kind: "sound" });
    expect(refused.body).toMatchObject({
      upload: { state: "refused", outcome: "words" },
      appealToken: expect.any(String),
    });
    const appeal = { appealToken: refused.body.appealToken };
    expect(await media(live.owner.credential, "appeal", appeal)).toEqual({
      status: 404,
      body: { error: "media_appeal_not_found" },
    });
    expect(await media(credential, "appeal", appeal)).toEqual({
      status: 200,
      body: { status: "open" },
    });
    expect(await media(credential, "appeal-status", appeal)).toEqual({
      status: 200,
      body: { status: "open" },
    });
    uploads.state.refuses = undefined;

    uploads.state.times = [
      [5, 100, 800],
      [11, 3000, 4500],
    ];
    const sent = await send(credential, "memo", { kind: "sound" });
    expect(sent).toMatchObject({ status: 200, body: { words: "Mill. Noon." } });
    expect(sent.body.times).toBeUndefined();
    const recording = (sent.body.upload as { item: string }).item;
    const stored = () =>
      sql(
        "SELECT concat_ws('|',state,words,times) FROM clockgrove.media_items WHERE kind='sound' AND item_id='" +
          recording +
          "'",
      );
    expect(await stored()).toBe("kept|Mill. Noon.|[[5, 100, 800], [11, 3000, 4500]]");
    expect(await media(credential, "erase", { item: recording })).toEqual(erased);
    expect(await stored()).toBe("erased");
    await cleanup();

    for (const times of [
      [[10, 0, 300]],
      [[11, 300, 300]],
      [
        [5, 500, 900],
        [11, 0, 300],
      ],
    ]) {
      uploads.state.times = times;
      expect((await send(credential, "memo", { kind: "sound" })).body).toMatchObject({
        upload: { state: "unchecked", outcome: "unreachable" },
      });
      expect(uploads.files.size).toBe(0);
    }
  });
}, 240_000);
