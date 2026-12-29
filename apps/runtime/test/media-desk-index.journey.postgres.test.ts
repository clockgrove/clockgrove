// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: The owner erases a file and the world takes out its thing, including on queued recovery.
import { randomUUID } from "node:crypto";
import { broughtObjectId, type RuntimeAuthorizationContext } from "@clockgrove/application";
import { expect, it } from "vitest";
import { playerMediaStore } from "../src/player-media-store.js";
import { passFile, standInDesk } from "./media-desk-stand-in.js";
import { advanceCommand } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

const BRINGER = "principal-runtime";
it("withdraws the deleted item alone, immediately or on recovery", async () => {
  const mediaOwner = randomUUID();
  const files = standInDesk((kind) => (kind === "photo" ? "A harbour wall." : "Gulls call."));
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
      const passed = (kind: "photo" | "sound") =>
        passFile(
          files,
          owner.withSqlClient,
          owner.scope as Parameters<typeof passFile>[2],
          {
            tenantId,
            principalId: BRINGER,
            privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
          } as unknown as RuntimeAuthorizationContext,
          kind,
          "file",
          Buffer.from(kind),
        );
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
      await sql(`UPDATE clockgrove.world_memberships SET grants=grants||ARRAY['runtime:world-observe',
        'runtime:world-inspect'] WHERE principal_id='${BRINGER}'`);
      await submit("join", "visitor.join");
      await submit("north", "visitor.move", { exit: "north" });
      const [photo, sound, spare] = [
        await passed("photo"),
        await passed("sound"),
        await passed("sound"),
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

      // Closing intake does not block owner withdrawal or its recovery.
      expect(
        await owner.request("/v1/runtime/media/status", { version: 1, ...owner.scope }),
      ).toEqual({
        status: 503,
        body: { error: "media_uploads_off", reason: "This world does not take files." },
      });
      const erase = (token: string) =>
        owner.request("/v1/runtime/media/owner", { version: 1, op: "erase", item: photo }, token);
      expect((await erase(randomUUID())).status).toBe(401);
      expect(await standing(photo)).toEqual(["kept:true", true]);
      expect((await erase(mediaOwner)).status).toBe(202);
      expect(await standing(photo)).toEqual(["erased:false", false]);
      const system = `system:world:${worldId}`;
      expect(await withdrawn()).toEqual([[photo, "desk", system]]);
      expect(
        await playerMediaStore(owner.withSqlClient, { tenantId, worldId }, 0).queue(sound),
      ).toBe(true);
      await owner.reconcileDispatches();
      expect(await standing(sound)).toEqual(["erased:false", false]);
      expect(await withdrawn()).toEqual([
        [photo, "desk", system],
        [sound, "desk", system],
      ]);
      expect(await standing(spare)).toEqual(["kept:true", false]);
      expect(await sql("SELECT count(*) FROM clockgrove.media_desk_gone")).toBe("0");
    },
    { mediaOwner },
  );
});
