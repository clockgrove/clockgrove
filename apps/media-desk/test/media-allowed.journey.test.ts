// Issue 1789: media reaches a visitor only where the world, the token's grant, what their app
// presents and the owner's budget at the desk allow. A real `RuntimeWorker` answers the Settings read
// on the visitor fixture world, asking a real desk server for its budget, and the desk checks the
// world's pass and its budget before it draws anything. All offline, on 127.0.0.1.
import { readFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { decodePrivateGameAnswer, MediaDeskPictures } from "@clockgrove/client";
import {
  type ClientPresents,
  decodeOpaqueId,
  decodeSettingsView,
  MEDIA_REFUSAL_SENTENCES,
  type SettingsView,
} from "@clockgrove/contracts";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it, vi } from "vitest";
import {
  type FixtureSource,
  sha256Hex,
} from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import { LOCAL_TEST_PRINCIPALS } from "../../runtime/local/test-auth.js";
import { createTestIssuer } from "../../runtime/local/test-issuer.js";
import { type MediaDeskPort, mediaDeskSigner } from "../../runtime/src/media-desk.js";
import { composeTrustedIssuers } from "../../runtime/src/trusted-issuers.js";
import { allowedMediaOf } from "../../runtime/src/visitors.js";
import { RuntimeWorker } from "../../runtime/src/worker.js";
import { authenticationFixture } from "../../runtime/test/auth-fixture.js";
import { createDesk } from "../src/desk.js";
import { createPictures, readLook } from "../src/picture/index.js";
import { createDeskServer } from "../src/server.js";
import { OWNER_TOKEN, recordedDeps } from "./recorded.js";

const SCOPE = {
  tenantId: "tenant-runtime",
  worldId: "world-runtime",
  timelineId: "timeline-runtime",
  spaceId: "space-runtime",
};
const POLICY = "policies/visitors.json";
const ALL = ["picture", "ambient_sound", "voice", "comic_strip", "gazette", "video"];
const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const answers = JSON.parse(await readFile(here("fixtures/pictures/answers.json"), "utf8")) as {
  ada: unknown[];
};
const before = decodePrivateGameAnswer(answers.ada[0]);
const answer = decodePrivateGameAnswer(answers.ada[1]);

/** The visitor fixture pack, its visitor policy allowing these media kinds. */
async function pack(allowedMedia: readonly string[]): Promise<FixtureSource> {
  const source = await buildVisitorWorldSource();
  const policy = decodeResource(source.resources[POLICY]!, POLICY) as Record<string, unknown>;
  const bytes = encodeResource({ ...policy, allowedMedia });
  source.resources[POLICY] = bytes;
  source.manifest.policies.find((entry: { path: string }) => entry.path === POLICY).sha256 =
    await sha256Hex(bytes);
  return source;
}

const ok = { allowed: true };
const no = (reason: string) => ({ allowed: false, reason });

/** A desk with the owner's budget, behind its HTTP server, and a world whose Settings read asks it. */
async function deskAndWorld(budgetMicrousd: number) {
  const recorded = await recordedDeps("clear", { budgetMicrousd });
  const desk = await createDesk(recorded.deps);
  const real = createPictures(await readLook(here("fixtures/pictures/ink/picture")));
  const draw = vi.fn(real.picture);
  const server: Server = createDeskServer(desk, {
    ownerToken: OWNER_TOKEN,
    pictures: { look: real.look, picture: draw },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const issuer = await createTestIssuer();
  const identity = decodeOpaqueId("identity-media", "ExternalIdentityId");
  const provider = composeTrustedIssuers(
    {
      TRUSTED_ISSUERS: JSON.stringify([{ ...issuer.setting, claims: { media: "media" } }]),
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
    tickets: unused,
    fetch: deskFetch,
  };
  let installed = await pack(ALL);
  const worker = new RuntimeWorker(fixture.authenticator, {
    getSpace: unused,
    sceneConnection: vi.fn(async () => new Response(null, { status: 204 })),
    allowedMedia: async () =>
      allowedMediaOf(
        Object.entries(installed.resources)
          .filter(([path]) => path.startsWith("policies/"))
          .map(([path, bytes]) => decodeResource(bytes, path)),
      ),
    mediaDesk,
  });
  const token = (granted: readonly string[]) =>
    issuer.mint("player", { claims: { media: granted } });
  /** One Settings read by the visitor, from an app that presents this, or says nothing. */
  const read = async (granted: readonly string[], presents?: ClientPresents) => {
    const response = await worker.fetch(
      new Request("http://runtime.test/v1/runtime/settings", {
        method: "POST",
        headers: {
          authorization: `Bearer ${await token(granted)}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ version: 1, ...SCOPE, ...(presents ? { presents } : {}) }),
      }),
    );
    expect(response.status).toBe(200);
    return decodeSettingsView(await response.json());
  };
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await desk.close();
  };
  return {
    recorded,
    desk,
    url,
    draw,
    deskFetch,
    read,
    signer,
    close,
    install: async (kinds: readonly string[]) => {
      installed = await pack(kinds);
    },
  };
}

/** The visitor's client: the answer in words at once, a picture only where the read allows. */
async function turn(url: string, settings: SettingsView) {
  const fetch = vi.fn(globalThis.fetch);
  const client = new MediaDeskPictures({ deskUrl: url, fetch });
  client.useSettings(settings);
  const made = client.turn(answer, before);
  expect(made.answer).toBe(answer);
  return { picture: await made.picture, requests: fetch.mock.calls.length };
}

it("gates each kind by world, grant, app and budget, and the desk makes nothing it refuses", async () => {
  const world = await deskAndWorld(1_000_000);
  try {
    // A visitor allowed everything: every kind allowed, the world's pass given, a picture drawn.
    const everything = await world.read(ALL, "both");
    expect(everything.media).toEqual(Object.fromEntries(ALL.map((kind) => [kind, ok])));
    expect(everything.mediaPass).toBeTypeOf("string");
    const drawn = await turn(world.url, everything);
    expect(drawn.picture?.alt).toMatch(/^You are in Lighthouse hall, in daylight\./u);
    expect(world.draw).toHaveBeenCalledTimes(1);

    // The first gate that fails is named: the world, then the grant, then the app.
    await world.install(["picture", "ambient_sound", "voice", "video"]);
    const mixed = await world.read(["picture", "voice", "video"], "pictures");
    expect(mixed.media).toEqual({
      picture: ok,
      ambient_sound: no("not_granted"),
      voice: no("client_cannot"),
      comic_strip: no("world_disallows"),
      gazette: no("world_disallows"),
      video: no("client_cannot"),
    });

    // The switch of app: the same visitor, with no restart, reads what each app can show.
    await world.install(ALL);
    const silent = await world.read(ALL);
    expect(silent.media).toEqual(
      Object.fromEntries(ALL.map((kind) => [kind, no("client_cannot")])),
    );
    expect(silent.mediaPass).toBeUndefined();
    const sound = await world.read(ALL, "sound");
    expect(sound.media).toEqual({
      picture: no("client_cannot"),
      ambient_sound: ok,
      voice: ok,
      comic_strip: no("client_cannot"),
      gazette: no("client_cannot"),
      video: no("client_cannot"),
    });
    const pictures = await world.read(ALL, "pictures");
    expect(pictures.media).toEqual({
      picture: ok,
      ambient_sound: no("client_cannot"),
      voice: no("client_cannot"),
      comic_strip: ok,
      gazette: ok,
      video: no("client_cannot"),
    });
    expect(await world.read(ALL, "both")).toMatchObject({ media: everything.media });

    // A refused picture is never asked for, and the words still come.
    for (const refused of [silent, sound])
      expect(await turn(world.url, refused)).toEqual({ picture: null, requests: 0 });

    // The desk checks the pass itself: none, or one without pictures, draws nothing.
    const counts = world.desk.counts();
    for (const bearer of ["", await world.signer.pass(SCOPE, "player", ["voice"])]) {
      const refused = await fetch(`${world.url}/pictures`, {
        method: "POST",
        headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
        body: JSON.stringify({ answer: answers.ada[1] }),
      });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: "media-not-allowed" });
    }
    expect(world.draw).toHaveBeenCalledTimes(1);
    expect(world.desk.counts()).toEqual(counts);
  } finally {
    await world.close();
  }

  // The owner's budget spent at the desk: the read says so, and the desk draws and spends nothing.
  const spent = await deskAndWorld(0);
  try {
    const read = await spent.read(["picture", "voice"], "both");
    expect(read.media).toEqual({
      picture: no("budget_spent"),
      ambient_sound: no("not_granted"),
      voice: no("budget_spent"),
      comic_strip: no("not_granted"),
      gazette: no("not_granted"),
      video: no("not_granted"),
    });
    expect(read.mediaPass).toBeUndefined();
    expect(await turn(spent.url, read)).toEqual({ picture: null, requests: 0 });
    // A read that passes no kind past the app never asks the desk.
    const asked = spent.deskFetch.mock.calls.length;
    await spent.read(["picture"], "sound");
    expect(spent.deskFetch.mock.calls.length).toBe(asked);

    const counts = spent.desk.counts();
    const stopped = await fetch(`${spent.url}/pictures`, {
      method: "POST",
      headers: { authorization: `Bearer ${await spent.recorded.worldPass("picture")}` },
      body: JSON.stringify({ answer: answers.ada[1] }),
    });
    expect(stopped.status).toBe(402);
    expect(await stopped.json()).toEqual({ error: "media-budget-spent" });
    expect(spent.draw).not.toHaveBeenCalled();
    expect(spent.desk.counts()).toEqual(counts);
  } finally {
    await spent.close();
  }

  // Each reason has a plain sentence for the player.
  expect(MEDIA_REFUSAL_SENTENCES).toEqual({
    world_disallows: "This world doesn't offer this kind of media, so it comes to you in words.",
    not_granted: "Your game hasn't given you this kind of media yet, so it comes to you in words.",
    client_cannot:
      "Your app can't show this kind of media, so it comes to you in words. Open the world in an app that can, and it shows there.",
    budget_spent:
      "This world has used up its media budget for now, so it comes to you in words. Try again later.",
  });
});
