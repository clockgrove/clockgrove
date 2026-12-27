// test-tier: 1
// test-seconds: 24
// test-claim: Knowing what media holds does not give a finder its unwitnessed history.
// test-reason: Real guest tools replay the journal and open media through the runtime.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { type Body, lighthouseWorld } from "./lighthouse-world.js";

it("separates who saw a photo or recording handled from who can open it", async () => {
  await lighthouseWorld("A bell.", async ({ tool }) => {
    const join = () => tool("shared_join", {});
    const actor = await join(),
      witness = await join(),
      finder = await join();
    const { token } = actor;
    const { notice } = await tool("shared_media", { token });
    const go = async (exit: string) =>
      expect((await tool("shared_go", { token: finder.token, exit })).outcome.status).toBe(
        "committed",
      );
    for (const kind of ["photo", "sound"]) {
      await go("north");
      const { upload } = await tool("shared_media_send", {
        token,
        kind,
        upload: btoa("a " + kind),
        agree: notice.version,
      });
      const { thingId: thing } = (await tool("shared_bring", { token, item: upload.item })).outcome;
      const why = (player: Body) => tool("play_why", { token: player.token, thing });
      const causes = async (player: Body) =>
        (await why(player)).causes.map((c: Body) => [c.category, c.by.id]);
      const carry = async (act: string) =>
        expect((await tool("shared_carry", { token, act, thingId: thing })).outcome.status).toBe(
          "committed",
        );
      expect(
        (await tool("shared_play", { token: witness.token, target: thing })).outcome.code,
      ).toBe("unknown-target");
      const text = "By the pier.";
      expect((await tool("shared_write", { token, target: thing, text })).outcome.status).toBe(
        "committed",
      );
      await carry("drop");
      await go("south");
      expect(await why(finder)).toMatchObject({ by: null, at: null, causes: [] });
      expect(
        (await tool("shared_play", { token: finder.token, target: thing })).media.words,
      ).toContain(text);
      // A witnessed placement remains the last one the finder knows after a later unseen one.
      await carry("pickup");
      await carry("drop");
      const seen = await why(finder);
      expect(seen.by.id).toBe(actor.personaId);
      expect(seen.causes.map((c: Body) => c.category)).toEqual(["left"]);
      await go("north");
      await carry("pickup");
      const tear = { token, target: thing };
      const { confirm } = (await tool("shared_tear", tear)).outcome;
      expect((await tool("shared_tear", { ...tear, confirm })).outcome.status).toBe("committed");
      await carry("drop");
      await go("south");
      expect(await why(finder)).toEqual(seen);
      for (const player of [actor, witness])
        expect(await causes(player)).toEqual(
          ["brought", "left", "written", "torn"].map((c) => [c, actor.personaId]),
        );
    }
  });
});
it("tells only witnesses about a film being left and torn", async ({ onTestFinished }) => {
  const thing = "beacon.hammer";
  const { call } = await (await guestWorlds(onTestFinished))("film", true, undefined, {
    time: "play",
    policy: ({ entities }) => ({
      livingOnly: true,
      carrying: true,
      entities: entities.map((item) =>
        item.id === thing ? { ...item, media: { kind: "film", description: "A gull." } } : item,
      ),
    }),
  });
  const { token, invitation, personaId } = (await call("play_start")).value;
  const witness = (await call("play_join", { invitation })).value;
  const act = async (name: string, args: object) =>
    (await call(name, { token, ...args })).value.outcome;
  expect((await act("shared_carry", { act: "pickup", thingId: thing })).status).toBe("committed");
  const { confirm } = await act("shared_tear", { target: thing });
  expect(await act("shared_tear", { target: thing, confirm })).toMatchObject({
    status: "committed",
  });
  expect((await act("shared_carry", { act: "drop", thingId: thing })).status).toBe("committed");
  const finder = (await call("play_join", { invitation })).value;
  const why = async (player: Body) =>
    (await call("play_why", { token: player.token, thing })).value;
  expect(await why(finder)).toMatchObject({ by: null, at: null, causes: [] });
  expect((await why(witness)).causes.map((c: Body) => [c.category, c.by.id])).toEqual([
    ["left", personaId],
    ["torn", personaId],
  ]);
});
