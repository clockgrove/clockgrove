// Issue 1789: media reaches a visitor only where the world, the token's grant, what their app
// presents and the owner's budget at the desk allow. A real `RuntimeWorker` answers the Settings read
// on the visitor fixture world, asking a real desk server for its budget, and the desk checks the
// world's pass and its budget before it draws anything. All offline, on 127.0.0.1.
import { MEDIA_REFUSAL_SENTENCES } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { ALL, answers, deskAndWorld, SCOPE, turn } from "./allowed-world.js";

const ok = { allowed: true };
const no = (reason: string) => ({ allowed: false, reason });

it("gates each kind by world, grant, app and budget, and the desk makes nothing it refuses", async () => {
  const world = await deskAndWorld(1_000_000);
  try {
    // A visitor allowed everything: every kind allowed, the world's pass given, a picture drawn.
    const everything = await world.read(ALL, "both");
    expect(everything.media).toEqual(Object.fromEntries(ALL.map((kind) => [kind, ok])));
    expect(everything.mediaPass).toBeTypeOf("string");
    const drawn = await turn(world.url, everything);
    expect(drawn.picture?.alt).toMatch(/^You are in Lighthouse hall, in daylight\./u);
    expect(world.draw).toHaveBeenCalledTimes(1);

    // The first gate that fails is named: the world, then the grant, then the app.
    await world.install(["picture", "ambient_sound", "voice", "video"]);
    const mixed = await world.read(["picture", "voice", "video"], "pictures");
    expect(mixed.media).toEqual({
      picture: ok,
      ambient_sound: no("not_granted"),
      voice: no("client_cannot"),
      comic_strip: no("world_disallows"),
      gazette: no("world_disallows"),
      video: no("client_cannot"),
    });

    // The switch of app: the same visitor, with no restart, reads what each app can show.
    await world.install(ALL);
    const silent = await world.read(ALL);
    expect(silent.media).toEqual(
      Object.fromEntries(ALL.map((kind) => [kind, no("client_cannot")])),
    );
    expect(silent.mediaPass).toBeUndefined();
    const sound = await world.read(ALL, "sound");
    expect(sound.media).toEqual({
      picture: no("client_cannot"),
      ambient_sound: ok,
      voice: ok,
      comic_strip: no("client_cannot"),
      gazette: no("client_cannot"),
      video: no("client_cannot"),
    });
    const pictures = await world.read(ALL, "pictures");
    expect(pictures.media).toEqual({
      picture: ok,
      ambient_sound: no("client_cannot"),
      voice: no("client_cannot"),
      comic_strip: ok,
      gazette: ok,
      video: no("client_cannot"),
    });
    expect(await world.read(ALL, "both")).toMatchObject({ media: everything.media });

    // A refused picture is never asked for, and the words still come.
    for (const refused of [silent, sound])
      expect(await turn(world.url, refused)).toEqual({ picture: null, requests: 0 });

    // The desk checks the pass itself: none, or one without pictures, draws nothing.
    const counts = world.desk.counts();
    for (const bearer of ["", await world.signer.pass(SCOPE, "player", ["voice"])]) {
      const refused = await fetch(`${world.url}/pictures`, {
        method: "POST",
        headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
        body: JSON.stringify({ answer: answers.ada[1] }),
      });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toEqual({ error: "media-not-allowed" });
    }
    expect(world.draw).toHaveBeenCalledTimes(1);
    expect(world.desk.counts()).toEqual(counts);
  } finally {
    await world.close();
  }

  // The owner's budget spent at the desk: the read says so, and the desk draws and spends nothing.
  const spent = await deskAndWorld(0);
  try {
    const read = await spent.read(["picture", "voice"], "both");
    expect(read.media).toEqual({
      picture: no("budget_spent"),
      ambient_sound: no("not_granted"),
      voice: no("budget_spent"),
      comic_strip: no("not_granted"),
      gazette: no("not_granted"),
      video: no("not_granted"),
    });
    expect(read.mediaPass).toBeUndefined();
    expect(await turn(spent.url, read)).toEqual({ picture: null, requests: 0 });
    // A read that passes no kind past the app never asks the desk.
    const asked = spent.deskFetch.mock.calls.length;
    await spent.read(["picture"], "sound");
    expect(spent.deskFetch.mock.calls.length).toBe(asked);

    const counts = spent.desk.counts();
    const stopped = await fetch(`${spent.url}/pictures`, {
      method: "POST",
      headers: { authorization: `Bearer ${await spent.recorded.worldPass("picture")}` },
      body: JSON.stringify({ answer: answers.ada[1] }),
    });
    expect(stopped.status).toBe(402);
    expect(await stopped.json()).toEqual({ error: "media-budget-spent" });
    expect(spent.draw).not.toHaveBeenCalled();
    expect(spent.desk.counts()).toEqual(counts);
  } finally {
    await spent.close();
  }

  // Each reason has a plain sentence for the player.
  expect(MEDIA_REFUSAL_SENTENCES).toEqual({
    world_disallows: "This world doesn't offer this kind of media, so it comes to you in words.",
    not_granted: "Your game hasn't given you this kind of media yet, so it comes to you in words.",
    client_cannot:
      "Your app can't show this kind of media, so it comes to you in words. Open the world in an app that can, and it shows there.",
    budget_spent:
      "This world has used up its media budget for now, so it comes to you in words. Try again later.",
  });
});
