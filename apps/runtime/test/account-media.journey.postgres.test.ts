// test-tier: 1
// test-seconds: 25
// test-claim: A trusted issuer's player gets their own turn and only their credential can open their picture and clip.
// test-reason: Real Worker, issuer verification, file route and real media command with recorded providers.
import { randomBytes } from "node:crypto";
import { SignJWT } from "jose";
import { expect, it } from "vitest";
import { member } from "./account-tools.js";
import { lighthouseWorld } from "./lighthouse-world.js";
import { recordedFactory } from "./recorded-factory.js";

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
  const { factory, inputs } = recordedFactory();
  await lighthouseWorld(
    "The lamp.",
    async ({ live, post, tool, answers }) => {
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
      expect(inputs[0]?.answer.guestId).toBe(personaId);
      const heard = await play("play_look", { token, turnMedia: "radio", presents: "sound" });
      expect(heard.blocks).toContainEqual(expect.objectContaining({ type: "audio" }));
      expect(inputs.at(-1)?.world.place.name).toBe("Lighthouse hall");
      expect(JSON.stringify(answers)).not.toContain(subject);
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
    { factory, hum: true, testOwner: { issuer, subject, key: key.toString("base64url") } },
  );
});
