// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5
// test-claim: Only the sender appeals a refusal over HTTP and MCP. A separate world credential reviews it and queues durable deletion.
import { randomUUID } from "node:crypto";
import { decodeBrowserScope, decodeOpaqueId } from "@clockgrove/contracts";
import { installAuthorization, type PostgreSqlClient } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { PostgreSqlMediaItems } from "../src/media-desk.js";
import { playerMediaStore } from "../src/player-media-store.js";
import type { RuntimeScope } from "../src/types.js";
import { withClient } from "./world-fixture.js";
import { nativeMcpClient } from "./world-owner/mcp.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("keeps appeals with their sender and reserves review and deletion for the media owner", async () => {
  const mediaOwner = randomUUID();
  await runNativeWorldOwnerJourney(
    "fixture/reference",
    async (owner) => {
      const { scope } = owner;
      const connect = <T>(run: (client: PostgreSqlClient) => Promise<T>) =>
        withClient(owner.fixture.environment, run);
      const store = playerMediaStore(connect, scope, 100);
      const sender = "principal-runtime";
      const begin = async (player = sender) => {
        const id = await store.begin(player, "sound", "invited", 20);
        if (!id) throw new Error("check refused");
        return id;
      };
      const refuse = async (player = sender) => {
        const id = await begin(player);
        expect(
          await store.finish(id, player, 4, {
            result: "refused",
            reason: "personal-text",
            appealable: true,
          }),
        ).toBe(true);
        return id;
      };
      const appealToken = await refuse();
      const another = await refuse("principal-outsider");
      const route = "/v1/runtime/media/";
      const manage = (input: object) =>
        owner.request(route + "owner", { version: 1, ...input }, mediaOwner);
      const member = (path: string, token = appealToken) =>
        owner.request(route + path, { version: 1, ...scope, appealToken: token });
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe')",
      );
      expect((await owner.request(route + "owner", { version: 1, op: "report" })).status).toBe(401);
      expect((await manage({ op: "report", worldId: "other" })).status).toBe(400);
      expect(await member("appeal", another)).toEqual({
        status: 404,
        body: { error: "media_appeal_not_found" },
      });
      expect(await member("appeal-status")).toEqual({
        status: 404,
        body: { error: "media_appeal_not_found" },
      });
      const mcp = nativeMcpClient("player", () => owner.token(), owner.fetch, {
        url: "https://runtime.example.test/mcp",
      });
      try {
        await mcp.connect();
        const args = { scope, appealToken };
        expect(await mcp.value("media_appeal", args)).toEqual({
          ok: true,
          status: 200,
          value: { status: "open" },
        });
        expect(await member("appeal")).toEqual({ status: 200, body: { status: "open" } });
        const report = await manage({ op: "report" });
        expect(report).toMatchObject({
          status: 200,
          body: {
            chargedMicrousd: 8,
            counts: { held: 2, "personal-text": 2 },
            appeals: [
              {
                id: appealToken,
                sender,
                category: "personal-text",
                mode: "invited",
                status: "open",
              },
            ],
            removals: [],
          },
        });
        expect(await manage({ op: "decide", appealToken, decision: "overturned" })).toEqual({
          status: 200,
          body: { status: "overturned" },
        });
        expect((await manage({ op: "decide", appealToken, decision: "upheld" })).status).toBe(404);
        expect(await member("appeal-status")).toEqual({
          status: 200,
          body: { status: "overturned" },
        });
        expect(await mcp.value("media_appeal_status", args)).toEqual({
          ok: true,
          status: 200,
          value: { status: "overturned" },
        });
      } finally {
        await mcp.client.close();
      }
      const item = await begin();
      const authorization = {
        tenantId: decodeOpaqueId(scope.tenantId, "TenantId"),
        principalId: decodeOpaqueId(sender, "PrincipalId"),
        privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
      } as const;
      expect(
        await store.finish(item, sender, 5, {
          result: "file",
          async record(client) {
            await installAuthorization(client, authorization);
            expect(
              await new PostgreSqlMediaItems(client).keepInTransaction(
                authorization,
                decodeBrowserScope(scope) as RuntimeScope,
                { item, kind: "sound", keep: "file", words: "a bell" },
                "kept",
              ),
            ).toBe("kept");
          },
        }),
      ).toBe(true);
      const key = "player-media/" + item;
      expect(
        (await owner.request("/artifacts", { op: "corrupt", key, text: "clean" })).status,
      ).toBe(200);
      const keys = async () => (await owner.request("/artifacts", { op: "keys" })).body;
      expect(await keys()).toContain(key);
      expect((await manage({ op: "erase", item: appealToken })).status).toBe(404);
      expect(await store.queue(item)).toBe(true);
      expect(await manage({ op: "report" })).toMatchObject({
        body: { withdrawals: [{ item, attempts: 0 }] },
      });
      expect(await manage({ op: "erase", item })).toEqual({ status: 202, body: { queued: true } });
      expect(
        await owner.sql(
          `SELECT state FROM clockgrove.media_desk_items WHERE item_id='${item}' AND words IS NULL`,
        ),
      ).toBe("erased");
      expect(await manage({ op: "report" })).toMatchObject({
        body: { withdrawals: [], removals: [{ job: item, attempts: 0 }] },
      });
      await owner.reconcileDispatches();
      expect(await keys()).not.toContain(key);
      expect(await manage({ op: "report" })).toMatchObject({ body: { removals: [] } });
    },
    { mediaOwner },
  );
});
