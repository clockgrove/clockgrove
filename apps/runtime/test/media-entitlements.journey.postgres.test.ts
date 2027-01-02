// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: Through dev:world, the Settings read allows a media kind only when the installed pack
//   allows it and the game's token grants it, the same on replay, and a malformed or wider grant
//   changes nothing

// Issue 1482: a world pack declares the media kinds it allows, a game grants kinds to a visitor
// through its trusted issuer's `media` claim, and the Settings read reports each kind as allowed
// only when both agree, the same on replay; a grant never widens the world and a malformed claim
// grants nothing. A shared-space guest gets the kinds the pack grants guests. Real dev:world: PostgreSQL, workerd and HTTP.
import { createHash, randomBytes } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeSettingsView } from "@clockgrove/contracts";
import { SignJWT } from "jose";
import { expect, it, onTestFinished } from "vitest";
import { type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { GUEST_JOIN_ROUTE, GUEST_PATH } from "../src/guest-shared.js";
import { guestScope, poster } from "./guest-shared-world.js";

const SOURCE = path.resolve(import.meta.dirname, "../../../examples/world-packs/shared-lighthouse");
const POLICY = "policies/visitors.json";
const issuer = {
  issuer: "https://game.example.test",
  audience: "clockgrove-local-fixture",
  claims: { media: "media" },
};
const subject = "media-test-owner";
const key = randomBytes(32).toString("base64url");

/** Copies the shared lighthouse, its policy allowing pictures and ambient sound, the sound to guests too. */
async function pack(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "media-entitlements-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await cp(SOURCE, directory, { recursive: true });
  const file = path.join(directory, "resources", POLICY);
  const policy = JSON.parse(await readFile(file, "utf8"));
  const bytes = JSON.stringify({
    ...policy,
    allowedMedia: ["picture", "ambient_sound"],
    guestMedia: ["ambient_sound", "voice"],
  });
  await writeFile(file, bytes);
  const manifestFile = path.join(directory, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  manifest.policies.find((entry: { path: string }) => entry.path === POLICY).sha256 = createHash(
    "sha256",
  )
    .update(bytes)
    .digest("hex");
  await writeFile(manifestFile, JSON.stringify(manifest));
  return directory;
}

const token = (claims: object) =>
  new SignJWT({ ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(issuer.issuer)
    .setAudience(issuer.audience)
    .setSubject(subject)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(Buffer.from(key, "base64url"));

const no = (reason: "world_disallows" | "not_granted") => ({ allowed: false, reason });
const ungranted = {
  picture: no("not_granted"),
  ambient_sound: no("not_granted"),
  voice: no("world_disallows"),
  comic_strip: no("world_disallows"),
  gazette: no("world_disallows"),
  video: no("world_disallows"),
};

it("reports media allowed only when the installed pack allows it and the token grants it", async () => {
  const stop = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<LocalWorldReady>();
  const running = runLocalWorld(
    { pack: await pack(), port: 0, sessionMs: 5 * 60_000, testOwner: { issuer, subject, key } },
    ready.resolve,
    stop.promise,
  );
  onTestFinished(async () => {
    stop.resolve();
    await running;
  });
  const world = await Promise.race([ready.promise, running]);
  if (!world) throw new Error("dev:world stopped before ready");
  const post = poster(world.origin);
  const settings = async (claims: object, bearer?: string) => {
    const response = await post(
      "/v1/runtime/settings",
      { version: 1, ...world.scope, presents: "both" },
      bearer ?? (await token(claims)),
    );
    expect(response.status).toBe(200);
    return decodeSettingsView(await response.json());
  };

  const [none, video, malformed, picture, replay] = [
    await settings({}),
    await settings({ media: ["video"] }),
    await settings({ media: "picture" }),
    await settings({ media: ["picture"] }),
    await settings({ media: ["picture"] }),
  ];
  for (const read of [none, video, malformed]) expect(read.media).toEqual(ungranted);
  expect(picture.media).toEqual({ ...ungranted, picture: { allowed: true } });
  expect(replay).toEqual(picture);
  // A guest's token carries no grant: the pack's `guestMedia` is theirs, within what it allows.
  const issued = await fetch(new URL(GUEST_PATH, world.origin), { method: "POST" });
  const { token: guest } = (await issued.json()) as { token: string };
  const scope = await guestScope(world.origin, guest);
  expect((await post(GUEST_JOIN_ROUTE, scope, guest)).status).toBe(200);
  expect((await settings({}, guest)).media).toEqual({
    ...ungranted,
    ambient_sound: { allowed: true },
  });
  for (const read of [video, malformed, picture])
    expect({ ...read, media: ungranted }).toEqual(none);
}, 240_000);
