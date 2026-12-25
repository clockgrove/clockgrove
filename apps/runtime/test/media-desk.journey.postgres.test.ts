// test-tier: 0
// test-seconds: 8
// test-claim: With the media desk on, the world signs a member's ticket for a kind its bringing
//   rules allow, and erase requests, keeps only a desk-signed receipt's id, kind and words
//   for that member and world, forgets an item only once the desk confirms its erase and never
//   takes its receipt again, and erases an unregistered item on its expired receipt.

// Issue 1926: with the media desk turned on, the world signs a member's upload ticket
// and erase request for a kind its bringing rules allow, accepts only a receipt the desk signed for
// this world and this member, and keeps the item's id, kind and words, never the file; it forgets
// an item only once the desk has erased it, and never takes its receipt again. Real dev:world:
// PostgreSQL, workerd and HTTP; the desk is a loopback stand-in that checks the world's erase
// requests as the desk does.
import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { exportJWK, generateKeyPair, type JWK, jwtVerify, SignJWT } from "jose";
import { expect, it, onTestFinished } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import * as database from "../../../scripts/database/lib.mjs";
import { type LocalDatabaseFixture, type LocalWorldReady, runLocalWorld } from "../local/world.js";
import { withClient } from "./world-fixture.js";

const LIGHTHOUSE = path.resolve(
  import.meta.dirname,
  "../../../examples/world-packs/shared-lighthouse",
);
const VISITORS = "policies/visitors.json";
const DESK = "clockgrove-media-desk";
// The world's name to the desk: the local origin and a digest of its tenant and world ids.
const worldName = (scope: { tenantId: string; worldId: string }) =>
  `clockgrove-local#world-${createHash("sha256").update(`${scope.tenantId}\0${scope.worldId}`).digest("hex")}`;

/** The shared lighthouse, whose visitors may bring photographs and keep them, and nothing else. */
async function lighthouseWithPhotographs(): Promise<string> {
  const pack = await mkdtemp(path.join(tmpdir(), "media-desk-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  await cp(LIGHTHOUSE, pack, { recursive: true });
  const file = path.join(pack, "resources", VISITORS);
  const policy = decodeResource(await readFile(file), VISITORS) as Record<string, unknown>;
  const bytes = encodeResource({
    ...policy,
    bringing: {
      level: "full",
      photograph: { becomes: "a print", needsLight: true, perVisitor: 3, worldTotal: 40 },
      filters: { hate: true, badLanguage: { words: ["drat", "Blast it"] } },
    },
  });
  await writeFile(file, bytes);
  const manifest = JSON.parse(await readFile(path.join(pack, "manifest.json"), "utf8"));
  manifest.policies.find((entry: { path: string }) => entry.path === VISITORS).sha256 = createHash(
    "sha256",
  )
    .update(bytes)
    .digest("hex");
  await writeFile(path.join(pack, "manifest.json"), JSON.stringify(manifest));
  return pack;
}

const keys = async () => {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { extractable: true });
  return {
    publicKey,
    privateJwk: await exportJWK(privateKey),
    publicJwk: await exportJWK(publicKey),
  };
};
const ed = ({ kty, crv, x, d }: JWK) => ({ kty, crv, x, ...(d && { d }) });

it("signs a member's tickets and requests, keeps only a desk receipt's words, and forgets an item only once the desk erased it", async () => {
  const world = await keys();
  const desk = await keys();
  const stranger = await keys();
  const pack = await lighthouseWithPhotographs();
  // The stand-in desk: the first erase fails, as a desk that is down; the others are checked and kept.
  const erased: unknown[] = [];
  let failures = 1;
  let issuer = "";
  const server = createServer(async (request, response) => {
    const token = request.headers.authorization?.replace(/^Bearer /u, "") ?? "";
    const { payload } = await jwtVerify(token, world.publicKey, {
      typ: "media-erase+jwt",
      audience: DESK,
      issuer,
    });
    const ok = request.url === "/erase" && failures-- <= 0;
    if (ok) erased.push(payload.item);
    response.writeHead(ok ? 200 : 503, { "content-type": "application/json" });
    response.end(JSON.stringify(ok ? { erased: true } : { error: "store" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as { port: number };
  const deskUrl = `http://127.0.0.1:${port}`;

  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const stop = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<LocalWorldReady>();
    const running = runLocalWorld(
      {
        database: { fixture, mode: "provision" },
        pack,
        port: 0,
        sessionMs: 5 * 60_000,
        mediaDesk: {
          desk: { url: deskUrl, publicKey: ed(desk.publicJwk) },
          signingKey: ed(world.privateJwk),
        },
      },
      ready.resolve,
      stop.promise,
    );
    onTestFinished(async () => {
      stop.resolve();
      await running;
    });
    const live = await Promise.race([ready.promise, running]);
    if (!live) throw new Error("dev:world stopped before ready");
    const { principalId, credential } = live.player;
    const WORLD = worldName(live.scope);
    issuer = WORLD;
    const media = async (route: string, body: object) => {
      const response = await fetch(new URL(`/v1/runtime/media/${route}`, live.origin), {
        method: "POST",
        headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
        body: JSON.stringify({ version: 1, ...live.scope, ...body }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, string> };
    };
    const kept = async () =>
      (
        await database.psqlQuery(
          fixture.tools,
          fixture.environment,
          "SELECT concat_ws('|',item_id,principal_id,kind,state,words) FROM clockgrove.media_desk_items ORDER BY recorded_at",
        )
      ).trim();

    // The member says yes to the notice (issue 1929), then gets a ticket: the claims the desk
    // requires, exactly; the lighthouse is open to strangers.
    const { notice } = (await media("status", {})).body as unknown as {
      notice: { version: string };
    };
    expect((await media("consent", { agree: notice.version })).status).toBe(200);
    const ticket = await media("ticket", { kind: "photo" });
    expect(ticket.status).toBe(200);
    expect(ticket.body).toMatchObject({
      mode: "open",
      deskUrl: `${deskUrl}/intake`,
      expiresInS: 600,
    });
    const claims = await jwtVerify(ticket.body.ticket!, world.publicKey, {
      typ: "media-ticket+jwt",
    });
    expect(Object.keys(claims.payload).sort()).toEqual(
      ["aud", "exp", "filters", "iat", "iss", "jti", "keep", "kind", "mode", "sub"].sort(),
    );
    expect(claims.payload).toMatchObject({
      iss: WORLD,
      aud: DESK,
      sub: principalId,
      kind: "photo",
      keep: "file",
      // The pack author's filters, as the pack declares them: off unless turned on.
      filters: { violence: false, hate: true, words: ["drat", "Blast it"] },
    });
    expect(claims.payload.exp! - claims.payload.iat!).toBe(600);
    // A kind the world's bringing rules don't name gets no ticket.
    expect(await media("ticket", { kind: "sound" })).toEqual({
      status: 403,
      body: { error: "media_not_allowed", reason: "This world doesn't take this kind of file." },
    });

    // Receipts: only the desk's, for this world and this member, with exactly the desk's claims.
    const item = crypto.randomUUID();
    const words = "A wet coat hangs beside iron stairs.";
    const receipt = (
      key: JWK,
      overrides: { aud?: string; sub?: string; item?: string; iat?: number } = {},
      extra = {},
    ) => {
      const iat = overrides.iat ?? Math.floor(Date.now() / 1000);
      return new SignJWT({
        item: overrides.item ?? item,
        kind: "photo",
        keep: "file",
        words,
        ...extra,
      })
        .setProtectedHeader({ alg: "EdDSA", typ: "media-receipt+jwt" })
        .setIssuer(DESK)
        .setAudience(overrides.aud ?? WORLD)
        .setSubject(overrides.sub ?? principalId)
        .setIssuedAt(iat)
        .setExpirationTime(iat + 7 * 86_400)
        .sign(key);
    };
    for (const forged of [
      await receipt(stranger.privateJwk),
      // Another world on the same origin, with the same key and the same player.
      await receipt(desk.privateJwk, {
        aud: worldName({ ...live.scope, worldId: `${live.scope.worldId}-other` }),
      }),
      await receipt(desk.privateJwk, { aud: "clockgrove-local" }),
      await receipt(desk.privateJwk, { sub: "someone-else" }),
      await receipt(desk.privateJwk, {}, { bytes: "AAAA" }),
    ])
      expect(await media("receipt", { receipt: forged })).toEqual({
        status: 422,
        body: { error: "media_receipt_refused" },
      });
    const file = (which: string, bearer = credential) =>
      fetch(new URL("/v1/runtime/media/file", live.origin), {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ version: 1, ...live.scope, item: which, presents: "pictures" }),
      });
    const nothing = async (which: string) => {
      const answer = await file(which);
      expect([answer.status, ((await answer.json()) as { error: string }).error]).toEqual([
        404,
        "media_not_opened",
      ]);
    };
    await nothing(item);
    const accepted = await media("receipt", { receipt: await receipt(desk.privateJwk) });
    expect(accepted).toEqual({ status: 200, body: { item, kind: "photo", words, kept: "file" } });
    const replay = await receipt(desk.privateJwk);
    expect(await media("receipt", { receipt: replay })).toEqual(accepted);
    expect(await kept()).toBe(`${item}|${principalId}|photo|kept|${words}`);

    // Their own file comes only as their settings let it: this world shows no pictures, so the desk
    // isn't asked. There is no link to ask for.
    const withheld = await file(item);
    expect([withheld.status, ((await withheld.json()) as { error: string }).error]).toEqual([
      403,
      "media_file_refused",
    ]);
    expect((await file(item, "none")).status).toBe(401);
    const link = new URL("/v1/runtime/media/link", live.origin);
    expect((await fetch(link, { method: "POST" })).status).toBe(404);

    // A desk that doesn't confirm leaves the item kept; once it confirms, the world forgets it.
    expect(await media("erase", { item })).toEqual({
      status: 502,
      body: { error: "media_desk_unreachable" },
    });
    expect(await kept()).toBe(`${item}|${principalId}|photo|kept|${words}`);
    expect(await media("erase", { item })).toEqual({ status: 200, body: { erased: true } });
    expect(erased).toEqual([item]);
    // Only a marker stays, with no words, and the receipt, still valid, never brings it back.
    expect(await kept()).toBe(`${item}|${principalId}|photo|erased`);
    expect(await media("receipt", { receipt: replay })).toEqual({
      status: 410,
      body: { error: "media_item_erased" },
    });
    expect(await kept()).toBe(`${item}|${principalId}|photo|erased`);
    await nothing(item);
    expect((await media("erase", { item })).status).toBe(404);

    // A finished item whose sender never registered it, back after its receipt expired: the
    // receipt can't register it, but it still proves the item theirs, so the world has it erased.
    const late = crypto.randomUUID();
    const expired = await receipt(desk.privateJwk, {
      item: late,
      iat: Math.floor(Date.now() / 1000) - 8 * 86_400,
    });
    expect((await media("receipt", { receipt: expired })).status).toBe(422);
    expect((await media("erase", { item: late })).status).toBe(404);
    const foreign = await receipt(desk.privateJwk, { item: late, sub: "someone-else" });
    expect((await media("erase", { receipt: foreign })).status).toBe(422);
    expect(await media("erase", { receipt: expired })).toEqual({
      status: 200,
      body: { erased: true },
    });
    expect(erased).toEqual([item, late]);
    expect(await kept()).toBe(
      `${item}|${principalId}|photo|erased\n${late}|${principalId}|photo|erased`,
    );

    // A registration whose insert hasn't committed yet, and an erase of the same item: the erase
    // waits for it, so the erase, the later of the two, is what stays, and no link is given.
    const raced = crypto.randomUUID();
    const racedReceipt = await receipt(desk.privateJwk, { item: raced });
    const sql = (query: string) => database.psqlQuery(fixture.tools, fixture.environment, query);
    const waiting = async (count: number) => {
      for (let tries = 0; tries < 600; tries += 1) {
        if ((await sql("SELECT count(*) FROM pg_locks WHERE NOT granted")).trim() === String(count))
          return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`expected ${count} waiting locks`);
    };
    await sql(
      `CREATE FUNCTION clockgrove.media_held() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.item_id='${raced}' AND NEW.state='kept' THEN PERFORM pg_advisory_xact_lock(19260); END IF; RETURN NEW; END $$; CREATE TRIGGER media_held AFTER INSERT ON clockgrove.media_desk_items FOR EACH ROW EXECUTE FUNCTION clockgrove.media_held()`,
    );
    const [registered, erasing] = await withClient(fixture.environment, async (client) => {
      await client.query("SELECT pg_advisory_lock(19260)");
      const registering = media("receipt", { receipt: racedReceipt });
      await waiting(1);
      const erasing = media("erase", { receipt: racedReceipt });
      await waiting(2);
      await client.query("SELECT pg_advisory_unlock(19260)");
      return Promise.all([registering, erasing]);
    });
    await sql(
      "DROP TRIGGER media_held ON clockgrove.media_desk_items; DROP FUNCTION clockgrove.media_held()",
    );
    expect(registered).toEqual({
      status: 200,
      body: { item: raced, kind: "photo", words, kept: "file" },
    });
    expect(erasing).toEqual({ status: 200, body: { erased: true } });
    expect(erased).toEqual([item, late, raced]);
    await nothing(raced);
    expect(await kept()).toBe(
      `${item}|${principalId}|photo|erased\n${late}|${principalId}|photo|erased\n${raced}|${principalId}|photo|erased`,
    );
  });
}, 240_000);
