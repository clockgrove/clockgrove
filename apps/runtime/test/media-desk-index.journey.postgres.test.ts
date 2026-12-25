// test-tier: 0
// test-seconds: 12
// test-claim: When the media desk deletes an item, its signed message makes the shared world forget
//  the item and take out the thing it became, by the world itself. With the message lost, the world
//  compares its kept ids with the desk's on its schedule and does the same after the second miss. A
//  forged message, an unanswered comparison and a first miss take nothing out.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { broughtObjectId, type RuntimeAuthorizationContext } from "@clockgrove/application";
import type { PrincipalId } from "@clockgrove/contracts";
import { exportJWK, generateKeyPair, type JWK } from "jose";
import { expect, it, onTestFinished } from "vitest";
import { createTicketBook } from "../../media-desk/src/tickets.js";
import {
  fixture as deskFile,
  OWNER_TOKEN,
  smallPhoto,
  startDesk,
} from "../../media-desk/test/recorded.js";
import { mediaDeskSigner, PostgreSqlMediaItems, worldIssuer } from "../src/media-desk.js";
import { MEDIA_GONE_ROUTE } from "../src/media-gone.js";
import { advanceCommand } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

// The runtime origin the harness gives the world, as which it signs to the desk.
const ORIGIN = "https://runtime.example.test";
const BRINGER = "principal-runtime" as PrincipalId;
const ed = ({ kty, crv, x, d }: JWK) => ({ kty, crv, x, ...(d && { d }) }) as JWK;

it("takes out what the desk deleted, told by its message or found by comparing", async () => {
  let deliver = async (_token: string) => false;
  const free = { maxCostMicrousd: () => 0 };
  const desk = await startDesk("clear", {
    describer: { ...free, describe: async () => ({ text: "A harbour wall.", costMicrousd: 0 }) },
    transcriber: { ...free, transcribe: async () => ({ text: "Gulls call.", costMicrousd: 0 }) },
    tellWorld: (_world, token) => deliver(token),
  });
  onTestFinished(() => desk.close());
  const publicKey = desk.tickets.deskPublicKey;
  const signer = mediaDeskSigner(
    { url: desk.url, worldKey: desk.worldSigningKey, deskKey: publicKey },
    ORIGIN,
  );
  let down = false;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const answer = down
      ? Response.json({ error: "internal" }, { status: 500 })
      : await fetch(`${desk.url}${request.url}`, {
          method: "POST",
          headers: { authorization: request.headers.authorization! },
          body: Buffer.concat(chunks),
        });
    response.writeHead(answer.status, { "content-type": "application/json" });
    response.end(await answer.text());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as { port: number };

  await runNativeWorldOwnerJourney(
    "fixture+recordings",
    async (owner) => {
      const { tenantId, worldId } = owner.scope;
      const sql = async (statement: string) => (await owner.sql(statement)).trim();
      const submit = async (key: string, type: string, fields: object = {}, at?: bigint) => {
        const command = advanceCommand(owner.world, key, 0n, at ?? null);
        const payload = { schemaVersion: 1, ...fields };
        const result = await owner.submit({ ...command, type, payload });
        expect(result.status, JSON.stringify(result.body)).toBe(200);
      };
      const passed = async (kind: "photo" | "sound", file: Uint8Array) => {
        const filters = { violence: false, hate: false, words: null };
        const world = { tenantId, worldId };
        const request = await signer.intake(
          ...([world, BRINGER, kind, "invited", "file", filters, randomUUID()] as const),
        );
        const sent = await fetch(`${desk.url}/intake`, {
          method: "POST",
          headers: { authorization: `Bearer ${request}` },
          body: new Uint8Array(file),
        });
        const { receipt: signed } = (await sent.json()) as { receipt: string };
        const receipt = await signer.receipt(world, signed, BRINGER);
        const authorization = {
          tenantId,
          principalId: BRINGER,
          privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
        } as unknown as RuntimeAuthorizationContext;
        const scope = owner.scope as unknown as Parameters<PostgreSqlMediaItems["keep"]>[1];
        await owner.withSqlClient((client) =>
          new PostgreSqlMediaItems(client).keep(authorization, scope, receipt, "kept"),
        );
        return receipt.item;
      };
      /** The desk's owner deletes an item there; whether the world was told. */
      const deleteAtDesk = async (item: string) => {
        const answer = await fetch(`${desk.url}/owner/items/${item}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${OWNER_TOKEN}` },
        });
        const { erased, told } = (await answer.json()) as { erased: boolean; told: boolean };
        expect(erased).toBe(true);
        return told;
      };
      const standing = async (item: string) => {
        const state = await sql(
          `SELECT state||':'||(words IS NOT NULL) FROM clockgrove.media_desk_items WHERE item_id='${item}'`,
        );
        const { body } = await owner.request("/v1/runtime/scene", { version: 1, ...owner.scope });
        return [state, JSON.stringify(body).includes(broughtObjectId(item))];
      };
      const withdrawn = async () =>
        JSON.parse(
          await sql(`SELECT coalesce(json_agg(json_build_array(payload->>'mediaId',payload->>'by',principal_id)
            ORDER BY partition_sequence),'[]') FROM clockgrove.events WHERE event_type='visitor.withdrawn'`),
        );
      /** One pass of the schedule, `minutes` after every item was last compared. */
      const pass = async (minutes: number) => {
        await sql(
          `UPDATE clockgrove.media_desk_items SET compared_at=now()-interval '${minutes} minutes'`,
        );
        await owner.reconcileDispatches();
      };

      await sql(`UPDATE clockgrove.world_memberships SET grants=grants||ARRAY['runtime:world-observe',
        'runtime:world-inspect'] WHERE principal_id='${BRINGER}'`);
      await submit("join", "visitor.join");
      await submit("north", "visitor.move", { exit: "north" });
      const [photo, sound, spare] = [
        await passed("photo", await smallPhoto()),
        await passed("sound", deskFile("voice-memo.m4a")),
        await passed("sound", deskFile("voice-memo.m4a")),
      ];
      for (const item of [photo, sound]) {
        await submit(`bring-${item}`, "visitor.bring", { item });
        const space = owner.scope.spaceId;
        const revision = `SELECT revision FROM clockgrove.partition_states WHERE space_id='${space}'`;
        const action = { kind: "drop", objectId: broughtObjectId(item) };
        await submit(`drop-${item}`, "visitor.mobility", { action }, BigInt(await sql(revision)));
      }
      expect([await standing(photo), await standing(sound)]).toEqual([
        ["kept:true", true],
        ["kept:true", true],
      ]);

      // Only the desk's own key says that an item is gone.
      const { privateKey } = await generateKeyPair("EdDSA", { extractable: true });
      const forger = createTicketBook({
        worldKey: ed(await exportJWK(privateKey)),
        deskKey: ed(await exportJWK(privateKey)),
      });
      const world = await worldIssuer(ORIGIN, { tenantId, worldId });
      const forged = await forger.signGone({ world, sender: BRINGER, item: photo });
      const send = (token: string) => owner.request(MEDIA_GONE_ROUTE, {}, token);
      expect((await send(forged)).status).toBe(401);
      expect(await standing(photo)).toEqual(["kept:true", true]);

      deliver = async (token) => {
        const { status, body } = await send(token);
        expect(body).toEqual({ gone: true, finished: true });
        return status === 200;
      };
      expect(await deleteAtDesk(photo)).toBe(true);
      expect(await standing(photo)).toEqual(["erased:false", false]);
      const system = `system:world:${worldId}`;
      expect(await withdrawn()).toEqual([[photo, "desk", system]]);

      // The next message is lost. Nothing goes while the desk can't answer, nor at the first miss,
      // which may be the world's own erase still under way.
      deliver = async () => false;
      expect(await deleteAtDesk(sound)).toBe(false);
      down = true;
      await pass(61);
      await pass(61);
      down = false;
      await pass(61);
      expect(await standing(sound)).toEqual(["kept:true", true]);
      await pass(9);
      expect(await standing(sound)).toEqual(["kept:true", true]);
      await pass(11);
      expect(await standing(sound)).toEqual(["erased:false", false]);
      expect(await withdrawn()).toEqual([
        [photo, "desk", system],
        [sound, "desk", system],
      ]);
      // What the desk still keeps stays, and nothing is left to finish.
      expect((await standing(spare))[0]).toBe("kept:true");
      expect(await sql("SELECT count(*) FROM clockgrove.media_desk_gone")).toBe("0");
    },
    {
      mediaDesk: {
        desk: { url: `http://127.0.0.1:${port}`, publicKey: ed(publicKey) },
        signingKey: ed(desk.worldSigningKey),
      },
    },
  );
}, 120_000);
