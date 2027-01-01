// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 14.2
// test-claim: A guest's keyed say and attempt repeated, concurrently or after a
//   restart, answer as the first did with the world acting and the referee consulted once, and the
//   key with another action is refused as reused; one shared keyed call runs at a time, a forced
//   overlapping repeat waiting for its answer, a paused refusal kept, a lost holder taken over,
//   and a move the world outran sent anew
import { expect, it } from "vitest";
import { decodeBrowserScope, WorldClient } from "../../../packages/client/src/index.js";
import { guestWorlds, line, mark, poster, sharedOnce } from "./guest-shared-world.js";

const reused = {
  ok: false,
  status: 409,
  error: "key-reused",
  reason: "This key was already used for a different action; send a new key for a new action.",
};
it("answers a shared guest's keyed say and attempt once, heard once, and refuses its key for another action", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("open", true);
  const a = (await call("play_join")).value;
  const b = (await call("play_join")).value;

  const say = { token: a.token, text: "Hello there.", key: "hello-1" };
  const said = await call("say", say);
  expect(said.value.outcome).toMatchObject({
    status: "committed",
    placeId: "beacon.hall",
    text: "You said: Hello there.",
  });
  expect((await call("wait", { token: b.token })).value.speech).toEqual([
    line(a.personaId, "Hello there."),
  ]);
  // The repeat is the first answer as it was, and leaves what a has not heard yet unread.
  await call("say", { token: b.token, text: "Hi back." });
  expect(await call("say", say)).toEqual(said);
  expect((await call("wait", { token: a.token })).value.speech).toContainEqual(
    line(b.personaId, "Hi back."),
  );
  for (const [tool, text] of [
    ["emote", "waves."],
    ["say", "Goodbye."],
  ] as const)
    expect(await call(tool, { token: a.token, text, key: "hello-1" })).toMatchObject({
      error: true,
      value: reused,
    });
  expect((await call("wait", { token: b.token })).value.speech).toEqual([]);

  const chip = { token: a.token, text: sharedOnce, key: "chip-1" };
  const [one, two] = await Promise.all([call("attempt", chip), call("attempt", chip)]);
  expect(one.value.outcome).toMatchObject({ status: "committed", ruling: mark });
  expect(two.value.outcome).toEqual(one.value.outcome);
  const unkeyed = await call("attempt", { token: a.token, text: sharedOnce });
  // Asked again without its key, the script fits the words to nothing.
  expect(unkeyed.value.outcome).toMatchObject({ status: "refused", code: "no-effect" });
});

it("runs one shared keyed call at a time: an overlapping repeat waits for its answer, a paused world's refusal is kept, and a lost holder's key is taken over", {
  timeout: 180_000,
}, async ({ onTestFinished }) => {
  // Each step of a keyed shared action can be held once, so an overlap is forced, not timed.
  const gates = new Map<
    string,
    { reached: PromiseWithResolvers<void>; held?: Promise<void> | undefined }
  >();
  const point = (step: string, key: string) => {
    let gate = gates.get(`${step} ${key}`);
    if (!gate) gates.set(`${step} ${key}`, (gate = { reached: Promise.withResolvers() }));
    return gate;
  };
  const reached = (step: string, key: string) => point(step, key).reached.promise;
  const hold = (step: string, key: string) => {
    const release = Promise.withResolvers<void>();
    point(step, key).held = release.promise;
    return release.resolve;
  };
  let skew = 0;
  const start = await guestWorlds(onTestFinished);
  const { call, world } = await start("overlap", true, undefined, {
    onGuestAction: async (step, key) => {
      const gate = point(step, key);
      const { held } = gate;
      gate.held = undefined;
      gate.reached.resolve();
      await held;
    },
    guestNow: () => Date.now() + skew,
  });
  const [a, b, c] = [
    (await call("play_join")).value,
    (await call("play_join")).value,
    (await call("play_join")).value,
  ];
  const heard = async (token: string) => (await call("wait", { token })).value.speech;

  // Two overlapping calls: the second waits for the first's answer, observing nothing itself.
  const once = { token: a.token, text: "Once only.", key: "once-1" };
  const claimed = hold("claim", "once-1");
  const answering = hold("answer", "once-1");
  const first = call("say", once);
  await reached("claim", "once-1");
  const second = call("say", once);
  await reached("wait", "once-1");
  claimed();
  // The first has observed and not yet kept its answer: a third guest speaks now.
  await reached("answer", "once-1");
  await call("say", { token: c.token, text: "Newer." });
  answering();
  const [one, two] = await Promise.all([first, second]);
  expect(one.value.outcome).toMatchObject({ status: "committed", text: "You said: Once only." });
  expect(two).toEqual(one);
  expect(await heard(b.token)).toEqual([
    line(a.personaId, "Once only."),
    line(c.personaId, "Newer."),
  ]);
  expect(await heard(a.token)).toEqual([line(c.personaId, "Newer.")]);

  // Refused while the world is paused: the overlapping repeat answers that refusal, and once the
  // world resumes the key still never speaks.
  const owner = (route: string, body: object) =>
    poster(world.origin)(`/v1/runtime/${route}`, body, world.owner.credential);
  const mode = (mode: string) =>
    owner("world-mode", { version: 1, ...world.scope, mode, reason: null });
  expect((await mode("paused")).status).toBe(200);
  const host = {
    scope: decodeBrowserScope(world.scope),
    credential: async () => world.owner.credential,
  };
  expect(await new WorldClient(world.origin).joinVisitor(host)).toMatchObject({
    status: "refused",
    refusal: { code: "world_mode_refused", reason: null },
  });
  const later = { token: a.token, text: "Not now.", key: "paused-1" };
  const pausedClaim = hold("claim", "paused-1");
  const refused = call("say", later);
  await reached("claim", "paused-1");
  const overlapping = call("say", later);
  await reached("wait", "paused-1");
  pausedClaim();
  const [no, again] = await Promise.all([refused, overlapping]);
  expect(no.value).toMatchObject({
    outcome: {
      status: "refused",
      code: "world_mode_refused",
      reason: "The world's current mode does not allow this action.",
    },
  });
  expect(again).toEqual(no);
  expect((await mode("active")).status).toBe(200);
  expect(await call("say", later)).toEqual(no);
  expect(await heard(b.token)).toEqual([]);

  // A holder lost after submitting, just before it observes: once its six-minute claim expires
  // the next call takes it over, resubmitting the kept bytes, and the world hears the line once.
  // The lost holder then resumes, finds its claim gone and reads nothing: a later line stays unread.
  const found = { token: a.token, text: "Lost and found.", key: "lost-1" };
  const lost = hold("check", "lost-1");
  const stuck = call("say", found);
  await reached("check", "lost-1");
  skew = 6 * 60_000 + 1_000;
  const taken = await call("say", found);
  expect(taken.value.outcome).toMatchObject({
    status: "committed",
    text: "You said: Lost and found.",
  });
  await call("say", { token: c.token, text: "Later." });
  lost();
  expect(await stuck).toEqual(taken);
  expect(await heard(b.token)).toEqual([
    line(a.personaId, "Lost and found."),
    line(c.personaId, "Later."),
  ]);
  expect(await heard(a.token)).toEqual([line(c.personaId, "Later.")]);

  // Time passes once a move is built from the world as it was: it is sent anew, and acts once.
  const [exit] = (await call("scene", { token: b.token })).value.exits;
  const go = { token: b.token, exit: exit.id, key: "go-1" };
  const sending = hold("bytes", "go-1");
  const going = call("go", go);
  await reached("bytes", "go-1");
  const passed = await owner("clock/advance", { ...world.scope, throughMs: 60 * 60_000 });
  expect(passed.status).toBe(200);
  sending();
  const gone = await going;
  expect(gone.value.outcome).toMatchObject({ status: "committed" });
  expect(await call("go", go)).toEqual(gone);
});
