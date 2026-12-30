// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 0.2
// test-claim: A visitor's Settings read reports each media kind as allowed only when the installed
//   pack allows it and their trusted token grants it, with the reason when not

// Issue 1482: a world pack declares the media kinds it allows, a game grants kinds to a visitor
// through a trusted issuer's token claim, and the visitor's Settings read reports each kind as
// allowed or refused with its reason, from an app that presents both pictures and sound. A real
// `RuntimeWorker` over the production trusted-issuer provider reads the installed fixture pack's
// policies through the production `allowedMediaOf`.
import { decodeOpaqueId, decodeSettingsView } from "@clockgrove/contracts";
import { createSimulatorPackPorts } from "@clockgrove/simulator";
import { decodeResource, encodeResource, validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it, vi } from "vitest";
import {
  type FixtureSource,
  sha256Hex,
} from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import { LOCAL_TEST_PRINCIPALS } from "../local/test-auth.js";
import { createTestIssuer } from "../local/test-issuer.js";
import { composeTrustedIssuers } from "../src/trusted-issuers.js";
import { allowedMediaOf } from "../src/visitors.js";
import { type RuntimeOwnerBindings, RuntimeWorker } from "../src/worker.js";
import { authenticationFixture } from "./auth-fixture.js";

const SCOPE = {
  tenantId: "tenant-runtime",
  worldId: "world-runtime",
  timelineId: "timeline-runtime",
  spaceId: "space-runtime",
};
const POLICY = "policies/visitors.json";
const identity = decodeOpaqueId("identity-media", "ExternalIdentityId");

/** The visitor fixture pack, its visitor policy declaring `allowedMedia` unless undefined. */
async function pack(allowedMedia?: readonly string[]): Promise<FixtureSource> {
  const source = await buildVisitorWorldSource();
  const policy = decodeResource(source.resources[POLICY]!, POLICY) as Record<string, unknown>;
  const bytes = encodeResource(allowedMedia === undefined ? policy : { ...policy, allowedMedia });
  source.resources[POLICY] = bytes;
  source.manifest.policies.find((entry: { path: string }) => entry.path === POLICY).sha256 =
    await sha256Hex(bytes);
  return source;
}

const ok = { allowed: true };
const no = (reason: "world_disallows" | "not_granted") => ({ allowed: false, reason });
const media = (overrides: Record<string, object> = {}) => ({
  picture: no("world_disallows"),
  ambient_sound: no("world_disallows"),
  voice: no("world_disallows"),
  comic_strip: no("world_disallows"),
  gazette: no("world_disallows"),
  video: no("world_disallows"),
  ...overrides,
});

it("reports media entitlements from the installed pack and the visitor's token", async () => {
  const ports = createSimulatorPackPorts({ sha256: sha256Hex });
  const [none, pictureAndSound, withVideo] = await Promise.all([
    pack(),
    pack(["picture", "ambient_sound"]),
    pack(["picture", "video"]),
  ]);
  for (const source of [none, pictureAndSound, withVideo])
    expect(await validateWorldPack(source, ports)).toMatchObject({ ok: true });
  expect(await validateWorldPack(await pack(["picture", "hologram"]), ports)).toMatchObject({
    ok: false,
    error: { code: "INVALID_POLICY" },
  });

  const issuer = await createTestIssuer();
  const provider = composeTrustedIssuers(
    {
      TRUSTED_ISSUERS: JSON.stringify([
        { ...issuer.setting, claims: { media: "media", ageVerified: "age_verified" } },
      ]),
      PROVIDER_ENVIRONMENT: "ci",
    },
    async (iss, subject) => (iss === issuer.issuer && subject === "player" ? identity : undefined),
  );
  const fixture = authenticationFixture(
    {
      provider,
      mapping: {
        resolvePrincipal: async (id) =>
          id.externalIdentityId === identity
            ? LOCAL_TEST_PRINCIPALS.observer.principalId
            : undefined,
      },
    },
    "observer",
  );
  fixture.setWorldGrants(
    ["runtime:no-op", "runtime:world-observe"].map((grant) => decodeOpaqueId(grant, "GrantRef")),
  );
  let installed = none;
  const allowedMedia = vi.fn<NonNullable<RuntimeOwnerBindings["allowedMedia"]>>(async () =>
    allowedMediaOf(
      Object.entries(installed.resources)
        .filter(([path]) => path.startsWith("policies/"))
        .map(([path, bytes]) => decodeResource(bytes, path)),
    ),
  );
  const getSpace = vi.fn<RuntimeOwnerBindings["getSpace"]>(() => {
    throw new Error("must not route");
  });
  const sceneConnection = vi.fn(async () => new Response(null, { status: 204 }));
  // No model gateway is bound: the read cannot call a model.
  const worker = new RuntimeWorker(fixture.authenticator, {
    getSpace,
    sceneConnection,
    allowedMedia,
  });
  const token = (granted?: unknown) =>
    issuer.mint("player", granted === undefined ? {} : { claims: { media: granted } });
  const settings = async (bearer: string) => {
    const response = await worker.fetch(
      new Request("http://runtime.test/v1/runtime/settings", {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ version: 1, ...SCOPE, presents: "both" }),
      }),
    );
    expect(response.status).toBe(200);
    const { media: entitlements, ...rest } = decodeSettingsView(await response.json());
    return { entitlements, rest };
  };

  const grantsVideo = await token(["video"]);
  const first = await settings(grantsVideo);
  expect(first.entitlements).toEqual(media());
  expect(await settings(grantsVideo)).toEqual(first);

  installed = pictureAndSound;
  const ungranted = await settings(await token());
  expect(ungranted.entitlements).toEqual(
    media({ picture: no("not_granted"), ambient_sound: no("not_granted") }),
  );
  expect((await settings(await token(["picture"]))).entitlements).toEqual(
    media({ picture: ok, ambient_sound: no("not_granted") }),
  );
  expect((await settings(grantsVideo)).entitlements).toEqual(
    media({ picture: no("not_granted"), ambient_sound: no("not_granted") }),
  );
  for (const malformed of ["picture", ["picture", "picture"], ["picture", "hologram"]])
    expect((await settings(await token(malformed))).entitlements).toEqual(ungranted.entitlements);

  installed = withVideo;
  const video = await settings(grantsVideo);
  expect(video.entitlements).toEqual(media({ picture: no("not_granted"), video: ok }));
  expect(await settings(grantsVideo)).toEqual(video);

  for (const read of [ungranted, video]) expect(read.rest).toEqual(first.rest);
  expect(allowedMedia).toHaveBeenCalledTimes(10);
  expect(getSpace).not.toHaveBeenCalled();
  expect(sceneConnection).not.toHaveBeenCalled();
});
