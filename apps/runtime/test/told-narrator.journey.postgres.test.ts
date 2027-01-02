// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: A player's app is told the narrator's voices in every look, played or watched, in the
//   town and in a private world, and a missing or unknown choice gets the usual one

import { expect, it } from "vitest";
import {
  decodeBrowserScope,
  LivingWorldClient,
  selectNarratorVoice,
  WorldClient,
} from "../../../packages/client/src/index.js";
import { guestWorlds, narrator } from "./guest-shared-world.js";

it("tells an app the narrator wherever its player looks", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const open = await (await guestWorlds(onTestFinished))("open", true);
  const a = (await open.call("play_join")).value;
  const sdk = new LivingWorldClient(open.client);
  const told = <T>(answer: { ok: true; value: T } | { ok: false; reason: string }) => {
    if (!answer.ok) throw new Error(answer.reason);
    return answer.value;
  };
  const own = told(await sdk.start({ name: "Ada" }));
  const { invitation } = told(await sdk.invite(own.token, "watch"));
  const watcher = told(await sdk.join({ invitation }));
  expect(watcher.as).toBe("watch");
  for (const { narrator: offered, look } of [own, watcher]) {
    expect(look.narrator).toEqual(narrator);
    for (const preferred of [undefined, "unlisted"])
      expect(selectNarratorVoice(offered, preferred)).toEqual(narrator.voices[0]);
  }
  const acted = await sdk.act(own.token, { action: { kind: "say", text: "Hello." } });
  expect(told(acted).look?.narrator).toEqual(narrator);
  const http = new WorldClient(open.world.origin);
  const { signal } = new AbortController();
  for (const { token, world } of [
    { token: a.token, world: open.world.scope },
    { token: own.token, world: own.world },
    { token: watcher.token, world: own.world },
  ]) {
    expect(told(await sdk.look(token)).look.narrator).toEqual(narrator);
    const scope = decodeBrowserScope(world);
    const look = await http.readVisitorLook(async () => token, scope, signal);
    expect(look.narrator).toEqual(narrator);
    const request = { turnMedia: "pictures" as const };
    const turn = await http.readTurnMedia(async () => token, scope, request, signal);
    expect(turn.answer?.narrator).toEqual(narrator);
  }
});
