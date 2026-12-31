// test-tier: 0
// test-seconds: 20
// test-claim: Guest MCP finds timed speech by sight in the configured scope and survives a lost server.
import { expect, it } from "vitest";
import { fixture } from "../apps/media-factory/test/recorded.ts";
import { mediaSearchIndex } from "../apps/runtime/src/media-search-index.ts";
import { mediaWorld } from "../apps/runtime/test/media-world.ts";
import { broughtObjectId } from "../packages/application/src/index.ts";
import { services } from "./media-search-services.mjs";

for (const search of ["room", "world"]) {
  it(`finds a timed recording through guest MCP with ${search} scope and keeps play available`, async () => {
    const { uploads, server, secret, stop, requests } = await services();
    const bringing = {
      level: "full",
      ...(search === "world" && { search }),
      recording: { becomes: "a tape", needsPlayer: false, perVisitor: 2, worldTotal: 3 },
    };
    await mediaWorld(
      uploads,
      bringing,
      async ({ live, app, withSqlClient }) => {
        const guest = await app();
        const { token } = (await guest.tool("play_join", {})).value;
        const tool = async (name, args = {}) => {
          const result = await guest.tool(name, { token, ...args });
          expect(result.error, name).toBe(false);
          return result.value;
        };
        const own = async (name, args) => {
          const answer = await guest.tool(name, args);
          expect(answer.error, JSON.stringify(answer.value)).toBe(false);
          return answer.value;
        };
        const { notice } = await tool("play_media");
        expect(notice.checkedBy.at(-1).service).toContain("GroveIndex");
        const sent = await tool("play_media_send", {
          kind: "sound",
          agree: notice.version,
          upload: Buffer.from(fixture("voice-memo.m4a")).toString("base64"),
        });
        expect(sent.upload.state).toBe("passed");
        const { thingId } = (
          await tool("play_act", { action: { kind: "bring", item: sent.upload.item } })
        ).outcome;
        expect(thingId).toBe(broughtObjectId(sent.upload.item));
        await tool("play_act", { action: { kind: "carry", act: "drop", thingId } });
        const { tenantId, worldId } = live.scope;
        const index = mediaSearchIndex({
          MEDIA_SEARCH: JSON.stringify({ tenantId, worldId, url: server.url }),
          MEDIA_SEARCH_KEY: secret,
        });
        await index.reconcile(withSqlClient);
        const find = async () => {
          const { time, may, ...matches } = await tool("play_media", { find: "cat" });
          return matches;
        };
        const matched = {
          status: "ok",
          message: "These might match, best matches first.",
          candidates: [
            {
              kind: "recording",
              objectId: thingId,
              spaceId: "beacon.hall",
              time: { startMs: 7920, endMs: 8400 },
            },
          ],
        };
        requests.length = 0;
        const first = await find();
        expect(requests).toContainEqual({ operation: "find", status: 200 });
        expect(first).toEqual(matched);
        // A private world of the town finds its own things alone, and the town never finds them.
        const { token: inside } = await own("play_start", {});
        const seek = async () =>
          (await own("play_media", { token: inside, find: "cat" })).candidates.map(
            ({ objectId }) => objectId,
          );
        expect(await seek()).toEqual([]);
        const { notice: privately } = await own("play_media", { token: inside });
        expect(privately.checkedBy.at(-1).service).toContain("GroveIndex");
        const memo = await own("play_media_send", {
          token: inside,
          kind: "sound",
          agree: privately.version,
          upload: Buffer.from(fixture("voice-memo.m4a")).toString("base64"),
        });
        const bring = { kind: "bring", item: memo.upload.item };
        const carried = await own("play_act", { token: inside, action: bring });
        await index.reconcile(withSqlClient);
        expect(await seek()).toEqual([carried.outcome.thingId]);
        expect(await find()).toEqual(matched);
        await tool("play_act", { action: { kind: "go", exit: "north" } });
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
          expect((await tool("play_look")).look.place).toBeDefined();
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
