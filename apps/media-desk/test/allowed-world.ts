// The visitor fixture world with a real `RuntimeWorker` answering its Settings read, and a real desk
// server on 127.0.0.1 that the world asks for its budget. Shared by the journeys of what an app gets.
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import {
  decodePrivateGameAnswer,
  MediaDeskPictures,
  type PrivateGameAnswer,
} from "@clockgrove/client";
import {
  type ClientPresents,
  decodeOpaqueId,
  decodeSettingsView,
  type SettingsView,
} from "@clockgrove/contracts";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { SignJWT } from "jose";
import { expect, vi } from "vitest";
import {
  type FixtureSource,
  sha256Hex,
} from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import { LOCAL_TEST_PRINCIPALS } from "../../runtime/local/test-auth.js";
import { createTestIssuer } from "../../runtime/local/test-issuer.js";
import { guestIssuerPort } from "../../runtime/src/guest-shared.js";
import { type MediaDeskPort, mediaDeskSigner } from "../../runtime/src/media-desk.js";
import { composeTrustedIssuers } from "../../runtime/src/trusted-issuers.js";
import { allowedMediaOf, guestMediaOf } from "../../runtime/src/visitors.js";
import { RuntimeWorker } from "../../runtime/src/worker.js";
import { authenticationFixture } from "../../runtime/test/auth-fixture.js";
import { createDesk } from "../src/desk.js";
import { createPictures, readLook, type Sounds } from "@clockgrove/media-factory/picture/index.js";
import { createDeskServer } from "../src/server.js";
import { OWNER_TOKEN, recordedDeps } from "./recorded.js";

export const SCOPE = {
  tenantId: "tenant-runtime",
  worldId: "world-runtime",
  timelineId: "timeline-runtime",
  spaceId: "space-runtime",
};
const POLICY = "policies/visitors.json";
export const ALL = ["picture", "ambient_sound", "voice", "comic_strip", "gazette", "video"];
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
export const answers = JSON.parse(
  await readFile(here("fixtures/pictures/answers.json"), "utf8"),
) as {
  ada: unknown[];
};
/** The visitor's answer before `answer`: the same hall, with the hammer still in it. */
export const before: PrivateGameAnswer = decodePrivateGameAnswer(answers.ada[0]);
export const answer: PrivateGameAnswer = decodePrivateGameAnswer(answers.ada[1]);

/** The visitor fixture pack, its visitor policy allowing these media kinds, and these to guests. */
async function pack(
  allowedMedia: readonly string[],
  guestMedia?: readonly string[],
): Promise<FixtureSource> {
  const source = await buildVisitorWorldSource();
  const policy = decodeResource(source.resources[POLICY]!, POLICY) as Record<string, unknown>;
  const bytes = encodeResource({
    ...policy,
    allowedMedia,
    ...(guestMedia && { sharedGuests: true, guestMedia }),
  });
  source.resources[POLICY] = bytes;
  source.manifest.policies.find((entry: { path: string }) => entry.path === POLICY).sha256 =
    await sha256Hex(bytes);
  return source;
}

const GUEST = "urn:clockgrove:private-games";

/**
 * The world whose Settings read asks the desk at `url`: its visitor signed in by a trusted issuer
 * whose token grants media, or, with `guest`, a guest of its shared space with the token its own
 * private games issued.
 */
export async function visitorWorld(
  { url, recorded }: { url: string; recorded: Awaited<ReturnType<typeof recordedDeps>> },
  guest = false,
) {
  const issuer = await createTestIssuer();
  const identity = decodeOpaqueId("identity-media", "ExternalIdentityId");
  const provider = composeTrustedIssuers(
    {
      TRUSTED_ISSUERS: JSON.stringify([{ ...issuer.setting, claims: { media: "media" } }]),
      PROVIDER_ENVIRONMENT: "ci",
    },
    async (iss, subject) =>
      (guest ? iss === GUEST : iss === issuer.issuer) && subject === "player"
        ? identity
        : undefined,
    {
      guest: guestIssuerPort(
        GUEST,
        async () =>
          Response.json({
            issuer: GUEST,
            subject: "player",
            audience: ["guests"],
            issuedAt: 1,
            expiresAt: 2,
            scope: SCOPE,
          }),
        "https://local",
      ),
    },
  );
  const principal = guest
    ? decodeOpaqueId("guest:player", "PrincipalId")
    : LOCAL_TEST_PRINCIPALS.observer.principalId;
  const fixture = authenticationFixture(
    {
      provider,
      mapping: {
        resolvePrincipal: async (id) =>
          id.externalIdentityId === identity ? principal : undefined,
      },
    },
    "observer",
    principal,
  );
  fixture.setWorldGrants(
    ["runtime:no-op", "runtime:world-observe"].map((grant) => decodeOpaqueId(grant, "GrantRef")),
  );
  const unused = () => {
    throw new Error("the Settings read touches no item, ticket, mode or bringing rule");
  };
  const signer = mediaDeskSigner(
    { url, worldKey: recorded.worldSigningKey, deskKey: recorded.tickets.deskPublicKey },
    "clockgrove-local",
  );
  const deskFetch = vi.fn(globalThis.fetch);
  const mediaDesk: MediaDeskPort = {
    url,
    signer,
    mode: unused,
    bringing: unused,
    items: unused,
    uploads: unused,
    fetch: deskFetch,
  };
  let installed = await pack(ALL);
  const policies = () =>
    Object.entries(installed.resources)
      .filter(([path]) => path.startsWith("policies/"))
      .map(([path, bytes]) => decodeResource(bytes, path));
  const worker = new RuntimeWorker(fixture.authenticator, {
    getSpace: unused,
    sceneConnection: vi.fn(async () => new Response(null, { status: 204 })),
    allowedMedia: async () => allowedMediaOf(policies()),
    guestMedia: async () => guestMediaOf(policies()),
    mediaDesk,
  });
  const token = (granted: readonly string[]) =>
    guest
      ? new SignJWT({ media: granted })
          .setProtectedHeader({ alg: "HS256" })
          .setIssuer(GUEST)
          .setSubject("player")
          .sign(new TextEncoder().encode("a-guest-key-of-thirty-two-bytes!"))
      : issuer.mint("player", { claims: { media: granted } });
  /** The visitor's Settings read with these fields beside the scope, as the world answers it. */
  const ask = async (granted: readonly string[], fields: object) =>
    worker.fetch(
      new Request("http://runtime.test/v1/runtime/settings", {
        method: "POST",
        headers: {
          authorization: `Bearer ${await token(granted)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1, ...SCOPE, ...fields }),
      }),
    );
  /** One Settings read by the visitor, from an app that presents this, or says nothing. */
  const read = async (granted: readonly string[], presents?: ClientPresents) => {
    const response = await ask(granted, presents ? { presents } : {});
    expect(response.status).toBe(200);
    return decodeSettingsView(await response.json());
  };
  return {
    ask,
    read,
    signer,
    deskFetch,
    install: async (kinds: readonly string[], guestKinds?: readonly string[]) => {
      installed = await pack(kinds, guestKinds);
    },
  };
}

/** A desk with the owner's budget, behind its HTTP server, and a world whose Settings read asks it. */
export async function deskAndWorld(budgetMicrousd: number, sounds?: Sounds) {
  const recorded = await recordedDeps("clear", { budgetMicrousd });
  const desk = await createDesk(recorded.deps);
  const real = createPictures(await readLook(here("fixtures/pictures/ink/picture")));
  const draw = vi.fn(real.picture);
  const server: Server = createDeskServer(desk, {
    ownerToken: OWNER_TOKEN,
    ...(sounds && { sounds }),
    pictures: { look: real.look, picture: draw },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const { ask, read, signer, deskFetch, install } = await visitorWorld({ url, recorded });
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await desk.close();
  };
  return {
    recorded,
    desk,
    url,
    pictures: real,
    draw,
    deskFetch,
    ask,
    read,
    signer,
    close,
    install,
  };
}

/** The visitor's client: the answer in words at once, a picture only where the read allows. */
export async function turn(url: string, settings: SettingsView) {
  const fetch = vi.fn(globalThis.fetch);
  const client = new MediaDeskPictures({ deskUrl: url, fetch });
  client.useSettings(settings);
  const made = client.turn(answer, before);
  expect(made.answer).toBe(answer);
  return { picture: await made.picture, requests: fetch.mock.calls.length };
}
