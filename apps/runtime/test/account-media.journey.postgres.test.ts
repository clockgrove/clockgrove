// test-tier: 1
// test-seconds: 25
// test-claim: A trusted issuer's player gets their own turn and only their credential can open their picture and clip.
// test-reason: Real Worker, issuer verification, file route and radio desk with recorded providers and loopback picture service.
import { randomBytes } from "node:crypto";
import { SignJWT } from "jose";
import { expect, it, onTestFinished } from "vitest";
import { closeRadioDesks, radioDesk } from "../../media-desk/test/radio-desk.js";
import { member } from "./account-tools.js";
import { lighthouseWorld } from "./lighthouse-world.js";

it("serves a player's picture and sound only to that player", async () => {
  const issuer = {
    issuer: "https://game.example.test",
    audience: "clockgrove-local-fixture",
    claims: { media: "media" },
  };
  const subject = "media-test-owner";
  const key = randomBytes(32);
  const credential = await new SignJWT({ media: ["picture", "voice"] })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuer.issuer)
    .setAudience(issuer.audience)
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(key);
  await lighthouseWorld(
    "The lamp.",
    async ({ live, desk, post, tool, answers }) => {
      const radio = await radioDesk({ worldKey: desk.worldKey, providerReady: Promise.resolve() });
      onTestFinished(closeRadioDesks);
      desk.state.radio = radio.url;
      const play = await member(live.origin, credential);
      const { token, personaId } = await play("play_join", { name: "Ada" });
      const friend = await tool("play_join", { name: "Ben" });
      expect(JSON.stringify(friend)).not.toContain(issuer.issuer);
      expect(JSON.stringify(friend)).not.toContain(subject);
      expect(friend.look.people).toContainEqual({ name: "Ada", kind: "visitor", id: personaId });
      const seen = await play("play_look", { token, turnMedia: "both", presents: "both" });
      expect(seen.blocks).toContainEqual(
        expect.objectContaining({ type: "image", mimeType: "image/png" }),
      );
      expect(desk.drawn[0]?.answer.guestId).toBe(personaId);
      expect(seen.clip).toEqual(expect.any(String));
      const collect = { clip: seen.clip, presents: "sound" };
      await expect
        .poll(async () => (await play("play_look", { ...collect, token })).blocks)
        .toContainEqual(expect.objectContaining({ type: "audio", mimeType: "audio/mpeg" }));
      await tool("play_look", { ...collect, token: friend.token });
      expect(JSON.parse(answers.at(-1)!).content.slice(1)).toEqual([
        { type: "text", text: "Sound clip unavailable. It isn't available just now." },
      ]);
      const agree = (await play("play_media", { token })).notice.version;
      const sent = await play("play_media_send", {
        token,
        agree,
        kind: "photo",
        upload: btoa("a photo"),
      });
      const file = (who: string) =>
        post(
          "/v1/runtime/media/file",
          { version: 1, ...live.scope, presents: "pictures", item: sent.upload.item },
          who,
        );
      const picture = await file(credential);
      expect(picture.headers.get("cache-control")).toBe("private, no-store");
      expect(await picture.text()).toBe("a photo");
      expect((await file(friend.token)).status).toBe(404);
    },
    { hum: true, testOwner: { issuer, subject, key: key.toString("base64url") } },
  );
});
