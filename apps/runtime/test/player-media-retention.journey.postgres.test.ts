// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A private upload requires agreement to the private world's retention notice, and a former player erases only their own.
import { expect, it } from "vitest";
import { guestScope } from "./guest-shared-world.js";
import { lighthouseWorld } from "./lighthouse-world.js";

it("shows the lifetime of the file and words before accepting a private upload", async () => {
  await lighthouseWorld("A boat.", async ({ tool, live, post, sql }) => {
    const town = await tool("play_join", {});
    const { token } = await tool("play_start", {});
    expect(token).toBeTypeOf("string");
    const ordinary = (await tool("play_media", { token: town.token })).notice;
    const { notice, agreed } = await tool("play_media", { token });
    expect(agreed).toBe(false);
    expect(notice.deleting).toContain(
      "When this private world is erased, your file and its words are erased with it.",
    );
    for (const { deleting } of [notice, ordinary])
      expect(deleting).toContain("within 24 hours is erased by itself");
    expect(notice.deleting).toContain("tear it up");
    expect(notice.version).not.toBe(ordinary.version);
    const scope = await guestScope(live.origin, token);
    const mismatch = await post(
      "/v1/runtime/media/consent",
      { version: 1, ...scope, agree: ordinary.version },
      token,
    );
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toMatchObject({ error: "media_notice_changed", notice });
    const sent = await tool("play_media_send", {
      token,
      kind: "photo",
      upload: btoa("boat"),
      agree: notice.version,
    });
    expect(sent.upload.state).toBe("passed");
    expect((await tool("play_media", { token })).agreed).toBe(true);

    // Whoever was removed, or left for good, erases what they brought and nothing of another's.
    for (const how of ["removed", "left"]) {
      const { token: guest } = await tool("play_join", {});
      const { invitation } = await tool("play_invite", { token, kind: "play" });
      const friend = await tool("play_join", { token: guest, invitation });
      const { upload } = await tool("play_media_send", {
        ...{ token: friend.token, kind: "photo", upload: btoa("boat"), agree: notice.version },
      });
      const { outcome } = await tool("shared_bring", { token: friend.token, item: upload.item });
      expect(outcome.status).toBe("committed");
      const ask = async (path: string, fields: object) => {
        const body = { version: 1, ...scope, ...fields };
        const answer = await post(`/v1/runtime/media/${path}`, body, friend.token);
        return [answer.status, await answer.json()];
      };
      if (how === "removed") await tool("play_remove", { token, personId: friend.personaId });
      else await tool("play_leave", { token: friend.token, permanent: true });
      const refused = await ask("status", {});
      expect(refused[0]).toBeGreaterThanOrEqual(401);
      expect(await ask("erase", { item: sent.upload.item })).toEqual(refused);
      expect(await ask("erase", { thing: outcome.thingId })).toEqual([200, { erased: true }]);
      expect(await ask("erase", { item: upload.item })).toEqual(refused);
      expect(
        await sql(`SELECT state || '/' || (SELECT payload->>'by' FROM clockgrove.events
          WHERE event_type='visitor.withdrawn' AND payload->>'objectId'='${outcome.thingId}')
          FROM clockgrove.media_items WHERE item_id='${upload.item}'`),
      ).toBe("erased/bringer");
    }
    expect(
      await sql(`SELECT state FROM clockgrove.media_items WHERE item_id='${sent.upload.item}'`),
    ).toBe("kept");
  });
});
