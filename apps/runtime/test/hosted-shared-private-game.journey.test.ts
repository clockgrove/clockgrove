// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 3.5
// test-claim: A deployed world's Worker lets a guest join a started game by invitation, each
//   visitor acting and reading only their own perceptions; words others hear wait for the world's
//   personal-details door.
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { bundleLocalWorker } from "../local/world.js";
import {
  localWorldSource,
  privateGameDefinition,
  serializePrivateGameDefinition,
} from "../local/world-pack.js";
import { privateGameDefinitionKey } from "../src/hosted-private-games.js";

const require = createRequire(import.meta.url);
const runtimeRequire = createRequire(require.resolve("wrangler/package.json"));
const { Miniflare, convertV4MiniflareOptions } = runtimeRequire("miniflare");

const ENTRY = path.resolve(import.meta.dirname, "../src/cloudflare-entry.ts");
const FIXTURE_WORLD = path.resolve(import.meta.dirname, "../../../worlds/fixture");
const origin = "https://shared.example";

it("lets a guest join a hosted game by invitation, each visitor acting and perceiving their own", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "hosted-shared-game-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const [script, published] = await Promise.all([
    bundleLocalWorker(directory, ENTRY),
    localWorldSource(FIXTURE_WORLD).then((source) => privateGameDefinition(source)),
  ]);
  const { policy } = published!.definition;
  const definition = serializePrivateGameDefinition({
    ...published!.definition,
    policy: { ...policy, game: { ...policy.game, visitors: { maximum: 2 } } },
  });
  const digest = createHash("sha256").update(definition).digest("hex");
  const world = new Miniflare(
    convertV4MiniflareOptions({
      name: "hosted-shared-private-game",
      host: "127.0.0.1",
      rootPath: directory,
      modulesRoot: path.dirname(script),
      modules: true,
      scriptPath: script,
      compatibilityDate: "2026-10-01",
      compatibilityFlags: ["nodejs_compat"],
      resourcePersistencePath: path.join(directory, "state"),
      cf: false,
      durableObjects: { PRIVATE_GAME_DO: { className: "PrivateGameDO", useSQLite: true } },
      r2Buckets: ["ASSETS_BUCKET"],
      bindings: {
        RUNTIME_ORIGIN: origin,
        TRUSTED_ISSUERS: "[]",
        PROVIDER_ENVIRONMENT: "local",
        PRIVATE_GAME_DEFINITION: digest,
        // The world's personal-details judge, with no database to admit its call (issue 1939).
        MODERATION_SHADOW_CONFIG: JSON.stringify({ modelAlias: "judge", model: "test/judge" }),
        VERCEL_AI_GATEWAY_API_KEY: randomUUID(),
        RUNTIME_SIGNING_SECRET: randomUUID(),
      },
    }),
  );
  onTestFinished(() => world.dispose());
  await world.ready;
  await (await world.getR2Bucket("ASSETS_BUCKET")).put(
    privateGameDefinitionKey(digest),
    definition,
  );

  const call = async (route: string, token?: string, body?: object) => {
    const response = await world.dispatchFetch(`${origin}/v1/private-games${route}`, {
      method: body ? "POST" : "GET",
      ...(token && { headers: { authorization: `Bearer ${token}` } }),
      ...(body && { body: JSON.stringify(body) }),
    });
    return { status: response.status as number, body: JSON.parse(await response.text()) };
  };

  const ada = await call("", undefined, { name: "Ada" });
  expect(ada.status).toBe(200);
  const id = `/${ada.body.answer.gameId}`;
  const invited = await call(`${id}/invitations`, ada.body.token, {});
  expect(invited).toMatchObject({ status: 200, body: { invitation: expect.any(String) } });

  // With no credential, the join mints the joiner's own guest token, as a start does.
  const bo = await call("/join", undefined, { invitation: invited.body.invitation, name: "Bo" });
  expect(bo.status).toBe(200);
  expect(bo.body.identity.issuer).toBe(`${origin}/private-games`);
  expect(bo.body.token).not.toBe(ada.body.token);
  expect(bo.body.answer.look.name).toBe("Lighthouse hall");
  expect(await call("/join", undefined, { invitation: invited.body.invitation })).toEqual({
    status: 403,
    body: { error: "invitation-refused", reason: "This invitation can't be used." },
  });

  // One act each: Bo goes north, Ada stays and listens; each turn is their own.
  const moved = await call(`${id}/act`, bo.body.token, { kind: "move", exit: "north" });
  expect(moved.body).toMatchObject({ turn: 1, look: { name: "Chart gallery" } });
  const listened = await call(`${id}/act`, ada.body.token, { kind: "listen" });
  expect(listened.body).toMatchObject({ turn: 1, look: { name: "Lighthouse hall" } });

  // Each reads only their own place and feed.
  const marker = "A brass rail holds old charts flat against the sea breeze.";
  const reads = async (token: string) =>
    JSON.stringify([
      await call(id, token),
      await call(`${id}/perceptions`, token),
      await call(`${id}/journal`, token),
    ]);
  expect(await reads(bo.body.token)).toContain(marker);
  expect(await reads(ada.body.token)).not.toContain(marker);
  // Ada perceives only Bo joining her in the hall and leaving it, not where he went.
  const boPerson = { id: "visitor-person-2", name: "Bo", kind: "visitor" };
  expect((await call(`${id}/perceptions`, ada.body.token)).body).toEqual({
    perceptions: [
      { position: 2, cause: 2, perception: { kind: "arrived", person: boPerson } },
      { position: 3, cause: 3, perception: { kind: "left", person: boPerson } },
    ],
  });

  // Words Bo will hear wait for the world's personal-details door; unadmitted, nothing is sent or
  // kept and Ada's turn is not spent.
  expect(
    await call(`${id}/act`, ada.body.token, { kind: "say", text: "Call me on 555-0100." }),
  ).toEqual({
    status: 503,
    body: {
      error: "personal-details-unavailable",
      reason:
        "The check for personal details did not answer, so nothing was sent or kept. Try again in a moment.",
    },
  });
  expect((await call(`${id}/act`, ada.body.token, { kind: "listen" })).body).toMatchObject({
    turn: 2,
  });
  expect(JSON.stringify(await call(`${id}/perceptions`, bo.body.token))).not.toContain("555-0100");
});
