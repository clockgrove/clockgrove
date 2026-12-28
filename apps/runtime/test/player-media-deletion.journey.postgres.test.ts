// test-tier: 0
// test-seconds: 12
// test-claim: Only the sender learns the deletion reason and the distant holder learns the loss.
import { expect, it } from "vitest";
import { lighthouseWorld } from "./lighthouse-world.js";

it("delivers the reason and the loss privately across rooms", async () => {
  await lighthouseWorld("A boat.", async ({ tool, post, live, move }) => {
    const join = async () => (await tool("play_join", {})).token;
    const token = await join(), holder = await join(), observer = await join();
    const agree = (await tool("play_media", {token})).notice.version;
    const news = async (token:string) => (await tool("play_look",{token})).perceived ?? [];
    for(const owner of [true,false]){
      const {upload} = await tool("play_media_send",{token,agree,kind:"photo",upload:btoa("boat")});
      const {thingId} = (await tool("shared_bring",{token,item:upload.item})).outcome;
      expect(await move(token,"drop",thingId)).toBe(200);
      expect(await move(holder,"pickup",thingId)).toBe(200);
      expect((await tool("shared_go",{token:holder,exit:"north"})).outcome.status).toBe("committed");
      for (const who of [token,holder,observer]) await news(who);
      const erased = await post("/v1/runtime/media/erase",{version:1,...live.scope,item:upload.item},owner ? live.owner.credential : token);
      expect(await erased.json()).toMatchObject({thing:"withdrawn"});
      expect(await news(token)).toEqual([owner ? "The world's owner deleted something you brought. It is gone." : "You deleted something you brought. It is gone."]);
      expect(await news(holder)).toEqual(["Something you held is gone: it was deleted."]);
      expect(await news(observer)).toEqual([]);
      expect(await news(holder)).toEqual([]);
      await tool("shared_go",{token:holder,exit:"south"});
    }
  });
});
