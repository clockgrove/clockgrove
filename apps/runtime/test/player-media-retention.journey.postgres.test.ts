// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A private upload requires agreement to the private world's retention notice.
import { expect, it } from "vitest";
import { guestScope } from "./guest-shared-world.js";
import { lighthouseWorld } from "./lighthouse-world.js";

it("shows the lifetime of the file and words before accepting a private upload", async () => {
  await lighthouseWorld("A boat.", async ({ tool, live, post }) => {
    const town = await tool("play_join", {});
    const { token } = await tool("play_start", {});
    expect(token).toBeTypeOf("string");
    const ordinary = (await tool("play_media", { token: town.token })).notice;
    const { notice, agreed } = await tool("play_media", { token });
    expect(agreed).toBe(false);
    expect(notice.deleting).toContain(
      "When this private world is erased, your file and its words are erased with it.",
    );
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
  });
});
