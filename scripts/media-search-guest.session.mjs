// test-tier: 0
// test-seconds: 20
// test-claim: Guest MCP finds timed speech by sight in the configured scope and survives a lost server.
import { expect, it } from "vitest";
import { fixture } from "../apps/media-desk/test/recorded.ts";
import { mediaSearchIndex } from "../apps/runtime/src/media-search-index.ts";
import { mediaWorld } from "../apps/runtime/test/media-world.ts";
import { broughtObjectId } from "../packages/application/src/index.ts";
import { services } from "./media-search-services.mjs";

for (const search of ["room", "world"]) {
  it(`finds a timed recording through guest MCP with ${search} scope and keeps play available`, async () => {
    const { desk, server, secret, stop, requests } = await services();
    const settings = {
      MEDIA_DESK: JSON.stringify({ url: desk.url, publicKey: desk.tickets.deskPublicKey }),
      MEDIA_DESK_SIGNING_JWK: JSON.stringify(desk.worldSigningKey),
    };
    const bringing = {
      level: "full",
      ...(search === "world" && { search }),
      recording: { becomes: "a tape", needsPlayer: false, perVisitor: 2, worldTotal: 3 },
    };
    await mediaWorld(
      { settings },
      bringing,
      async ({ live, app, withSqlClient }) => {
        const guest = await app();
        const { token } = (await guest.tool("shared_join", {})).value;
        const tool = async (name, args = {}) => {
          const result = await guest.tool(name, { token, ...args });
          expect(result.error, name).toBe(false);
          return result.value;
        };
        const { notice } = await tool("shared_media");
        expect(notice.checkedBy.at(-1).service).toContain("GroveIndex");
        const sent = await tool("shared_media_send", {
          kind: "sound",
          agree: notice.version,
          upload: Buffer.from(fixture("voice-memo.m4a")).toString("base64"),
        });
        expect(sent.upload.state).toBe("passed");
        const { thingId } = (await tool("shared_bring", { item: sent.upload.item })).outcome;
        expect(thingId).toBe(broughtObjectId(sent.upload.item));
        await tool("shared_carry", { act: "drop", thingId });
        const { tenantId, worldId } = live.scope;
        const index = mediaSearchIndex({
          MEDIA_SEARCH: JSON.stringify({ tenantId, worldId, url: server.url }),
          MEDIA_SEARCH_KEY: secret,
        });
        await index.reconcile(withSqlClient);
        const find = () => tool("shared_media_search", { words: "cat" });
        const matched = {
          status: "ok",
          message: "These might match, best matches first.",
          candidates: [
            {
              kind: "recording",
              objectId: thingId,
              spaceId: "beacon.hall",
              time: { startMs: 6100, endMs: 8100 },
            },
          ],
        };
        requests.length = 0;
        const first = await find();
        expect(requests).toContainEqual({ operation: "find", status: 200 });
        expect(first).toEqual(matched);
        await tool("shared_go", { exit: "north" });
        expect(await find()).toEqual(
          search === "world"
            ? matched
            : { status: "ok", message: "Nothing matched. Try adding a detail.", candidates: [] },
        );
        if (search === "world") {
          await stop();
          expect(await find()).toEqual({
            status: "unavailable",
            message: "Media search is unavailable. Try again later.",
          });
          expect((await tool("shared_look")).place).toBeDefined();
        }
      },
      { mediaSearch: { url: server.url, key: secret } },
      {
        archetypes: [],
        acceptsGifts: [],
        bindings: [
          {
            policyId: "beacon.hands",
            policyVersion: "1",
            scopeType: "world",
            scopeId: "clockgrove.shared-lighthouse",
            rules: {
              drop: "allow",
              pickup: "allow",
              moveWithinSpace: "allow",
              crossSpace: "allow",
            },
          },
        ],
      },
    );
  });
}
