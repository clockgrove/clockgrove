// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: Only the sender learns the reason for deletion or file loss and the distant holder learns the loss, also when erased from another place.
import { expect, it } from "vitest";
import { type Body, type LighthouseWorld, lighthouseWorld } from "./lighthouse-world.js";

it("delivers the reason and the loss privately across rooms", async () => {
  await lighthouseWorld("A boat.", async ({ tool, post, live, move }) => {
    const join = async () => (await tool("play_join", {})).token;
    const token = await join(),
      holder = await join(),
      observer = await join();
    const agree = (await tool("play_media", { token })).notice.version;
    const news = async (token: string) => {
      const { items, perceived } = await tool("play_look", { token });
      return items
        .filter((item: Body) => item.category === "withdrawal")
        .map((item: Body) => {
          expect(item.private).toBe(true);
          expect(perceived).not.toContain(item.text);
          return item.text;
        });
    };
    const reasons = {
      owner: "The world's owner deleted something you brought. It is gone.",
      bringer: "You deleted something you brought. It is gone.",
      tear: "Something you brought was torn up. Its file and words are gone.",
    };
    for (const by of ["owner", "bringer", "tear"] as const) {
      const { upload } = await tool("play_media_send", {
        token,
        agree,
        kind: by === "tear" ? "sound" : "photo",
        upload: btoa("boat"),
      });
      const { thingId } = (await tool("shared_bring", { token, item: upload.item })).outcome;
      expect(await move(token, "drop", thingId)).toBe(200);
      expect(await move(holder, "pickup", thingId)).toBe(200);
      expect((await tool("shared_go", { token: holder, exit: "north" })).outcome.status).toBe(
        "committed",
      );
      for (const who of [token, holder, observer]) await news(who);
      let torn: Body | undefined;
      if (by === "tear") {
        const args = { token: holder, target: thingId };
        const warning = await tool("shared_tear", args);
        torn = await tool("shared_tear", { ...args, confirm: warning.outcome.confirm });
        expect(torn.outcome.status).toBe("committed");
      } else {
        const erased = await post(
          "/v1/runtime/media/erase",
          { version: 1, ...live.scope, item: upload.item },
          by === "owner" ? live.owner.credential : token,
        );
        expect(await erased.json()).toMatchObject({ thing: "withdrawn" });
      }
      expect(await news(token)).toEqual([reasons[by]]);
      const loss = "Something you held is gone: it was deleted.";
      if (torn)
        expect(torn.items).toContainEqual(
          expect.objectContaining({ private: true, category: "withdrawal", text: loss }),
        );
      else expect(await news(holder)).toEqual([loss]);
      expect(await news(observer)).toEqual([]);
      expect(await news(holder)).toEqual([]);
      await tool("shared_go", { token: holder, exit: "south" });
    }
  });
});

it("reports a lost file privately without blaming the owner", async () => {
  let sweep: () => Promise<void>;
  await lighthouseWorld(
    "A boat.",
    async ({ tool, uploads, sql }) => {
      const { token } = await tool("play_join", {});
      const agree = (await tool("play_media", { token })).notice.version;
      const { upload } = await tool("play_media_send", {
        token,
        agree,
        kind: "photo",
        upload: btoa("boat"),
      });
      const { thingId } = (await tool("shared_bring", { token, item: upload.item })).outcome;
      expect(uploads.files.delete(upload.item)).toBe(true);
      await sql(`INSERT INTO clockgrove.media_gone (tenant_id, world_id, item_id, principal_id)
        SELECT tenant_id, world_id, item_id, principal_id FROM clockgrove.media_items
        WHERE item_id='${upload.item}'`);
      await sweep();
      expect(
        await sql(`SELECT payload->>'by' FROM clockgrove.events
        WHERE event_type='visitor.withdrawn' AND payload->>'objectId'='${thingId}'`),
      ).toBe("world");
      const { items, perceived } = await tool("play_look", { token });
      const text = "The file of something you brought was deleted. It is gone.";
      expect(items.filter((item: Body) => item.category === "withdrawal")).toEqual([
        expect.objectContaining({ private: true, text }),
      ]);
      expect(perceived).not.toContain(text);
    },
    {
      onGuestFixture: ({ scheduled }) => {
        sweep = scheduled;
      },
    },
  );
});

it("takes a thing out of its own place when it is erased from another", async () => {
  const places = [
    { placeId: "beacon.ground", spaces: ["beacon.hall", "beacon.store"] },
    { placeId: "beacon.above", spaces: ["beacon.upper", "beacon.tower"] },
  ];
  const run = async ({ tool, post, live, move, sql }: LighthouseWorld) => {
    const { token } = await tool("play_join", {});
    const holder = (await tool("play_join", {})).token;
    const agree = (await tool("play_media", { token })).notice.version;
    for (const by of ["bringer", "owner"]) {
      const { upload } = await tool("play_media_send", {
        ...{ token, agree, kind: "photo", upload: btoa("boat") },
      });
      const { thingId } = (await tool("shared_bring", { token, item: upload.item })).outcome;
      expect(await move(token, "drop", thingId)).toBe(200);
      expect(await move(holder, "pickup", thingId)).toBe(200);
      const erased = await post(
        "/v1/runtime/media/erase",
        { version: 1, ...live.scope, spaceId: "beacon.upper", item: upload.item },
        by === "owner" ? live.owner.credential : token,
      );
      expect(await erased.json()).toEqual({ erased: true, thing: "elsewhere" });
      expect(
        await sql(`SELECT payload->>'by' FROM clockgrove.events
          WHERE event_type='visitor.withdrawn' AND payload->>'objectId'='${thingId}'`),
      ).toBe(by);
      expect((await tool("play_look", { token: holder })).items).toContainEqual(
        expect.objectContaining({ text: "Something you held is gone: it was deleted." }),
      );
    }
    expect(await sql("SELECT count(*) FROM clockgrove.media_gone")).toBe("0");
  };
  await lighthouseWorld("A boat.", run, { places });
});
