// test-tier: 0
// test-seconds: 12
// test-claim: expiry and surrender retry desk erasure, find lost uploads and older orphans, and leave live media alone.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JWK } from "jose";
import { expect, it, onTestFinished } from "vitest";
import { expiryStorage } from "../../media-desk/test/expiry-storage.js";
import { fixture, smallPhoto, startDesk } from "../../media-desk/test/recorded.js";
import { expireKeptWorlds } from "../src/cloudflare-entry.js";
import { mediaDeskSigner, worldIssuer } from "../src/media-desk.js";
import { openTown, packBirth, start, TOWN } from "./kept-world-fixture.js";
import { connectionString, holdCluster, testWorld, truthOf, withClient } from "./world-fixture.js";

it("retries expired media, compares older leftovers and preserves live files until surrender", async () => {
  const db = await holdCluster((opened) => openTown(opened, 3));
  onTestFinished(() => db.close());
  const sql = truthOf(db.fixture);
  const pack = packBirth(
    await testWorld("../packages/simulator/test/fixtures/neutral/fixture/reference"),
  );
  const born = (id: string) => withClient(db.fixture.environment, (c) => start(c, pack, id));
  const { worldId } = await born("idle");
  const live = (await born("live")).worldId;
  const directory = await mkdtemp(join(tmpdir(), "expiry-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const { answers, keeper, names } = await expiryStorage(directory);
  let failing = "";
  const desk = await startDesk("clear", {
    answers,
    keeper: {
      ...keeper,
      async erase(id) {
        if (id === failing) throw new Error("one storage deletion failed");
        await keeper.erase(id);
      },
    },
  });
  onTestFinished(() => desk.close());
  const origin = "https://runtime.example.test";
  const signer = mediaDeskSigner(
    { url: desk.url, worldKey: desk.worldSigningKey, deskKey: desk.tickets.deskPublicKey },
    origin,
  );
  const key = ({ kty, crv, x, d }: JWK) => JSON.stringify({ kty, crv, x, d });
  const sender = "person";
  const photo = await smallPhoto();
  async function send(id: string, kind: "photo" | "sound", keep: "file" | "words" = "file") {
    const world = { tenantId: TOWN, worldId: id };
    const upload = randomUUID();
    const ticket = await signer.intake(
      world,
      sender,
      kind,
      "invited",
      keep,
      { hate: false, violence: false, words: null },
      upload,
    );
    const sent = await fetch(desk.url + "/intake", {
      method: "POST",
      headers: { authorization: "Bearer " + ticket },
      body: new Uint8Array(kind === "photo" ? photo : fixture("voice-memo.m4a")),
    });
    expect(sent.status).toBe(200);
    const { receipt } = (await sent.json()) as { receipt: string };
    const { item } = await signer.receipt(world, receipt, sender);
    return { upload, item };
  }
  const picture = await send(worldId, "photo");
  const sound = await send(worldId, "sound");
  const unclaimed = await send(worldId, "photo");
  const old = await send("already-gone", "sound");
  const words = await send("already-gone", "photo", "words");
  const survivor = await send(live, "photo");
  await sql(`INSERT INTO clockgrove.media_desk_items(tenant_id,world_id,item_id,principal_id,kind,state,words)
 VALUES ('${TOWN}','${worldId}','${picture.item}','person','photo','kept','a picture'),
 ('${TOWN}','${worldId}','${sound.item}','person','sound','kept','a recording');
 INSERT INTO clockgrove.media_desk_tickets(tenant_id,world_id,ticket_id,principal_id,kind,state,issued_at,expires_at)
 VALUES ('${TOWN}','${worldId}','${unclaimed.upload}','person','photo','checking',now(),now()+interval '10 minutes');
 UPDATE clockgrove_birth.kept_worlds SET played_at=now()-interval '2 years' WHERE world_id='${worldId}'`);
  let down = true;
  let comparing = false;
  const sweep = () =>
    expireKeptWorlds({
      HYPERDRIVE: { connectionString: connectionString(db.fixture.environment) },
      RUNTIME_ORIGIN: origin,
      MEDIA_DESK: JSON.stringify({
        url: desk.url,
        publicKey: JSON.parse(key(desk.tickets.deskPublicKey)),
      }),
      MEDIA_DESK_SIGNING_JWK: key(desk.worldSigningKey),
      MEDIA_DESK_SERVICE: {
        fetch: (...args: Parameters<typeof fetch>) =>
          down || (!comparing && String(args[0]).endsWith("/items/missing"))
            ? Promise.reject(new Error("offline"))
            : fetch(...args),
      },
    } as unknown as Parameters<typeof expireKeptWorlds>[0]);
  const queued = () =>
    sql("SELECT string_agg(subject,',' ORDER BY subject) FROM clockgrove_birth.expired_media");
  const due = () => sql("UPDATE clockgrove_birth.expired_media SET next_at=now()");
  expect((await sweep())?.worlds).toBe(1);
  expect(await queued()).toBe([picture.item, sound.item, unclaimed.upload].sort().join(","));
  for (const { item } of [picture, sound, unclaimed, old, survivor])
    expect(await keeper.has(item)).toBe(true);
  expect((await answers.read(words.item, Date.now()))?.status).toBe("passed");
  down = false;
  failing = picture.item;
  await due();
  await sweep();
  expect(await queued()).toBe(picture.item);
  expect(await keeper.has(picture.item)).toBe(true);
  expect(await keeper.has(survivor.item)).toBe(true);
  // No inventory yet. Only the ticket could have identified the uncollected file.
  expect(await keeper.has(old.item)).toBe(true);
  expect(await keeper.has(unclaimed.item)).toBe(false);
  expect(await answers.read(unclaimed.item, Date.now())).toBeUndefined();
  comparing = true;
  await sweep();
  expect(await keeper.has(survivor.item)).toBe(true);
  for (const { item } of [sound, old, words]) {
    expect(await keeper.has(item)).toBe(false);
    expect(await answers.read(item, Date.now())).toBeUndefined();
  }
  failing = "";
  await due();
  await sql(`UPDATE clockgrove_birth.kept_worlds SET surrendered=true WHERE world_id='${live}'`);
  expect((await sweep())?.worlds).toBe(1);
  expect(await names()).toEqual([]);
  for (const table of [
    "clockgrove_birth.expired_media",
    "clockgrove.media_desk_items",
    "clockgrove.media_desk_tickets",
  ])
    expect(await sql("SELECT count(*) FROM " + table)).toBe("0");

  // More work than a claim can hold, with no world rows to start from.
  const world = await worldIssuer(origin, { tenantId: TOWN, worldId: "already-gone" });
  for (let i = 0; i < 51; i++) {
    const id = randomUUID();
    await keeper.keep(id, "photo", new TextEncoder().encode(id), { world, sender });
    await keeper.finish(id);
  }
  await sweep();
  expect(await sql("SELECT count(*) FROM clockgrove_birth.expired_media")).toBe("30");
  expect(await names()).toHaveLength(31);
  await sweep();
  expect(await sql("SELECT count(*) FROM clockgrove_birth.expired_media")).toBe("11");
  expect(await names()).toHaveLength(11);
  await sweep();
  expect(await names()).toEqual([]);
});
