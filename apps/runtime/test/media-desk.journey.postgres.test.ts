// test-tier: 0
// test-seconds: 8
// test-claim: With the media desk on, the world signs the desk one request per file, for a member and
//   a kind its bringing rules allow; keeps only a desk-signed receipt's id, kind and words for that
//   member and world; and forgets an item only once the desk confirms its erase, for good.

// Issues 1926 and 2228: real dev:world (PostgreSQL, workerd and HTTP); the desk is a loopback
// stand-in that checks the world's requests as the desk does.
import { generateKeyPair } from "jose";
import { expect, it, onTestFinished } from "vitest";
import { standInDesk } from "./media-desk-stand-in.js";
import { mediaWorld } from "./media-world.js";

const DESK = "clockgrove-media-desk";
const words = "A wet coat hangs beside iron stairs.";

it("signs the desk's requests, keeps only a desk receipt's words, and forgets an item only once the desk erased it", async () => {
  const desk = await standInDesk(() => words);
  onTestFinished(desk.close);
  const stranger = await generateKeyPair("EdDSA");
  const bringing = {
    level: "full",
    recording: { becomes: "a cassette", needsPlayer: true, perVisitor: 3, worldTotal: 40 },
    photograph: { becomes: "a print", needsLight: true, perVisitor: 3, worldTotal: 40 },
    filters: { hate: true, badLanguage: { words: ["drat", "Blast it"] } },
  };
  await mediaWorld(desk, bringing, async ({ live, name, sql, media, send }) => {
    const { principalId, credential } = live.player;
    const kept = () =>
      sql(
        "SELECT concat_ws('|',item_id,principal_id,kind,state,words) FROM clockgrove.media_desk_items ORDER BY recorded_at",
      );
    const { notice } = (await media(credential, "status")).body as { notice: { version: string } };
    await media(credential, "consent", { agree: notice.version });

    // The claims the desk requires, exactly; the lighthouse is open to strangers.
    const answer = await send(credential, "a photo");
    expect(answer.status).toBe(200);
    const { owner: _owner, ...claims } = desk.intakes[0]!.claims;
    const { uploadId, item } = answer.body.upload as { uploadId: string; item: string };
    expect(claims).toEqual({
      iss: name,
      aud: DESK,
      sub: principalId,
      jti: uploadId,
      iat: expect.any(Number),
      exp: Number(claims.iat) + 300,
      kind: "photo",
      keep: "file",
      mode: "open",
      // The pack author's filters, as the pack declares them: off unless turned on.
      filters: { violence: false, hate: true, words: ["drat", "Blast it"] },
    });
    expect(answer.body).toEqual({
      upload: { uploadId, kind: "photo", state: "passed", item },
      words,
      kept: "file",
    });
    expect(await kept()).toBe(`${item}|${principalId}|photo|kept|${words}`);

    // Receipts: only the desk's, for this world and this member, with exactly the desk's claims.
    const right = { kind: "photo", keep: "file", words, aud: name, sub: principalId };
    for (const [forged, key] of [
      [right, stranger.privateKey],
      // Another world on the same origin, with the same key and the same player.
      [{ ...right, aud: name.replace(/.{4}$/u, "0000") }],
      [{ ...right, aud: "clockgrove-local" }],
      [{ ...right, sub: "someone-else" }],
      [{ ...right, times: [[words.length, 0, 1000]] }],
      [{ ...right, bytes: "AAAA" }],
      [{ ...right, kind: "sound" }],
    ] as const) {
      desk.state.receipt = (given) => desk.receipt({ ...forged, item: given }, key);
      expect(await send(credential, "a photo")).toEqual({
        status: 422,
        body: { error: "media_receipt_refused" },
      });
      // Each would hold a place until it ran out.
      await sql("UPDATE clockgrove.media_desk_tickets SET expires_at = issued_at");
    }
    expect(await kept()).toBe(`${item}|${principalId}|photo|kept|${words}`);

    // Their own file comes only as their settings let it: this world shows no pictures, so the desk
    // isn't asked. There is no link to ask for.
    const file = (bearer: string) => media(bearer, "file", { item, presents: "pictures" });
    expect(await file(credential)).toMatchObject({
      status: 403,
      body: { error: "media_file_refused" },
    });
    expect((await file("none")).status).toBe(401);
    const link = new URL("/v1/runtime/media/link", live.origin);
    expect((await fetch(link, { method: "POST" })).status).toBe(404);

    // A desk that doesn't confirm leaves the item kept; once it confirms, the world forgets it.
    desk.state.down = true;
    expect(await media(credential, "erase", { item })).toEqual({
      status: 502,
      body: { error: "media_desk_unreachable" },
    });
    expect(await kept()).toBe(`${item}|${principalId}|photo|kept|${words}`);
    desk.state.down = false;
    const erased = { status: 200, body: { erased: true } };
    expect(await media(credential, "erase", { item })).toEqual(erased);
    expect(desk.erased).toEqual([item]);
    // Only a marker stays, with no words, and a receipt for it, still valid, never brings it back.
    expect(await kept()).toBe(`${item}|${principalId}|photo|erased`);
    desk.state.receipt = () => desk.receipt({ ...right, item });
    expect(await send(credential, "a photo")).toEqual({
      status: 410,
      body: { error: "media_item_erased" },
    });
    expect(await kept()).toBe(`${item}|${principalId}|photo|erased`);
    expect((await file(credential)).status).toBe(404);
    expect((await media(credential, "erase", { item })).status).toBe(404);
    desk.state.receipt = undefined;

    // A file the desk didn't judge: its own sentence for it, on the send, in the list and later.
    for (const [category, reason] of [
      ["photos-off", "Photos can't be accepted right now, so nothing was kept."],
      ["busy", "Too many files are being checked right now. Please try again in a little while."],
      ["timeout", "Checking this file took too long, so it was deleted and nothing was kept."],
      ["check-failed", "This file couldn't be checked, so it was deleted and nothing was kept."],
    ] as const) {
      desk.state.refuses = { category, reason };
      const { upload } = (await send(credential, "a photo")).body as {
        upload: { uploadId: string };
      };
      expect(upload).toMatchObject({ state: "unchecked", outcome: category, reason });
      const { uploads } = (await media(credential, "status")).body as { uploads: unknown[] };
      expect(uploads[0]).toEqual(upload);
      const { uploadId } = upload;
      expect((await media(credential, "collect", { uploadId })).body).toEqual({ upload });
    }
    desk.state.refuses = undefined;

    // A file that passed after the world stopped waiting, whose player comes back once the desk's
    // answer is gone too: they erase it by its upload, nobody else can, and it never comes back.
    desk.state.silent = true;
    const { upload } = (await send(credential, "a photo")).body as { upload: { uploadId: string } };
    desk.state.silent = false;
    const [[late, answered]] = [...desk.answers].slice(-1) as [[string, Record<string, unknown>]];
    desk.answers.delete(late);
    const byUpload = { uploadId: upload.uploadId };
    expect(await media(credential, "erase", byUpload)).toMatchObject({
      status: 409,
      body: { error: "media_still_checking" },
    });
    await sql("UPDATE clockgrove.media_desk_tickets SET expires_at = issued_at");
    const latest = async () =>
      ((await media(credential, "status")).body as { uploads: unknown[] }).uploads[0];
    expect(await latest()).toMatchObject({ state: "unchecked", outcome: "expired" });
    await media(live.owner.credential, "erase", byUpload);
    expect(desk.files.has(late)).toBe(true);
    desk.state.down = true;
    expect((await media(credential, "erase", byUpload)).status).toBe(502);
    desk.state.down = false;
    expect(await media(credential, "erase", byUpload)).toEqual(erased);
    expect(desk.files.has(late)).toBe(false);
    expect(await latest()).toMatchObject({
      state: "refused",
      outcome: "erased",
      reason: "You deleted this file, so nothing was kept.",
    });
    desk.answers.set(late, answered);
    expect((await media(credential, "collect", byUpload)).body.words).toBeUndefined();
    expect(await kept()).not.toContain(words);

    const memo = { ...right, kind: "sound", words: "Mill. Noon." };
    desk.state.receipt = (item) =>
      desk.receipt({
        ...memo,
        item,
        times: [
          [5, 100, 800],
          [11, 3000, 4500],
        ],
      });
    const sent = await send(credential, "memo", { kind: "sound" });
    expect(sent).toMatchObject({ status: 200, body: { words: "Mill. Noon." } });
    expect(sent.body.times).toBeUndefined();
    const recording = (sent.body.upload as { item: string }).item;
    const stored = () =>
      sql(
        "SELECT concat_ws('|',state,words,times) FROM clockgrove.media_desk_items WHERE kind='sound' AND item_id='" +
          recording +
          "'",
      );
    expect(await stored()).toBe("kept|Mill. Noon.|[[5, 100, 800], [11, 3000, 4500]]");
    expect(await media(credential, "erase", { item: recording })).toEqual(erased);
    expect(await stored()).toBe("erased");

    // Refused receipts leave their checks open until expiry. Use the three slots last.
    for (const times of [
      [[10, 0, 300]],
      [[11, 300, 300]],
      [
        [5, 500, 900],
        [11, 0, 300],
      ],
    ]) {
      desk.state.receipt = (item) => desk.receipt({ ...memo, item, times });
      expect((await send(credential, "memo", { kind: "sound" })).body).toEqual({
        error: "media_receipt_refused",
      });
    }
  });
}, 240_000);
