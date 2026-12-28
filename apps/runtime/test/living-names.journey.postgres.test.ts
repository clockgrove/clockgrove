// test-tier: 1
// test-seconds: 27
// test-claim: Living handles, names and time-free choices agree across looks and acts with and without discovery.
// test-reason: Exercises guest tools and the command receipts of real PostgreSQL worlds.
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";

it("names one reachable thing and records a choice without spending a turn", async ({
  onTestFinished,
}) => {
  const serve = await guestWorlds(onTestFinished);
  for (const hidden of [false, true]) {
    const world = await serve(hidden ? "find" : "plain", true, undefined, {
      time: "play",
      policy: ({ entities }) => ({
        entities: entities.map((item) => {
          if (item.id === "beacon.axe-01") return { ...item, name: "beacon.hammer" };
          if (item.id === "beacon.desk" || item.id === "beacon.chair")
            return { ...item, name: "Oak board" };
          if (hidden && item.id === "beacon.glass")
            return { ...item, name: "Oak board", discoverBy: "touch" };
          return item;
        }),
      }),
    });
    const { call } = world;
    const { read, replays } = journalOf(world);
    const { token } = (await call("shared_join")).value;
    const run = async (tool: string, args = {}) => {
      const answer = await call(tool, { token, ...args });
      expect(answer.error, answer.text).toBe(false);
      return answer.value;
    };
    const look = await run("shared_look");
    const handle = "visitor-object-5";
    expect(look.things).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: handle, name: "Hammer" }),
        expect.objectContaining({ id: "beacon.axe-01", name: "beacon.hammer" }),
      ]),
    );
    const clock = () => read("SELECT simulation_time FROM clockgrove.partition_states");
    const before = await clock();
    const reason = "Which one? Hammer (visitor-object-5) or beacon.hammer (beacon.axe-01)?";
    const carry = (thingId: string, act = "pickup") => run("shared_carry", { act, thingId });
    expect((await carry("beacon.hammer")).outcome).toMatchObject({
      status: "refused",
      code: "unavailable",
      reason,
    });
    const boards = "Which one? Oak board (beacon.desk) or Oak board (beacon.chair)?";
    expect((await run("shared_examine", { target: "board" })).outcome.reason).toBe(boards);
    expect(
      (await run("shared_use", { toolId: handle, targetId: "Oak board", use: "strike" })).outcome
        .reason,
    ).toBe(boards);
    expect(await clock()).toEqual(before);
    const [guest] = await read(
      "SELECT principal_id FROM clockgrove.events WHERE event_type='VisitorTransition'",
    );
    expect(
      await read(
        `SELECT result->'events' AS events FROM clockgrove.command_receipts
 WHERE result#>>'{value,refusal,reason}'=$1 AND convert_from(command_bytes,'UTF8') LIKE '%beacon.hammer%'`,
        [reason],
        guest?.principal_id,
      ),
    ).toEqual([{ events: [] }]);
    expect((await carry(handle)).outcome.status).toBe("committed");
    expect((await run("shared_look")).inventory).toEqual([handle]);
    expect(
      (await run("shared_use", { toolId: handle, targetId: "beacon.desk", use: "strike" })).outcome
        .status,
    ).toBe("committed");
    expect((await carry("Hammer", "drop")).outcome.status).toBe("committed");
    expect((await carry("the hammer")).outcome.status).toBe("committed");
    expect((await run("shared_go", { exit: "north" })).outcome.status).toBe("committed");
    expect((await carry("beacon.hammer", "drop")).outcome.status).toBe("committed");
    // Here the same ID stands alone again, even on an ordinary map with no handles.
    expect((await carry("Hammer")).outcome.status).toBe("committed");
    expect((await run("shared_look")).inventory).toEqual(["beacon.hammer"]);
    expect((await run("shared_go", { exit: look.place.name })).outcome.status).toBe("committed");
    expect((await run("shared_look")).inventory).toEqual([handle]);
    if (!hidden) {
      for (const name of [handle, "beacon.master"]) {
        const joined = await call("play_join", { name });
        expect(joined.error, joined.text).toBe(false);
        expect((await run("shared_look")).people).toContainEqual(
          expect.objectContaining({ id: joined.value.personaId, name }),
        );
      }
      expect((await run("shared_examine", { target: handle })).outcome.examined.name).toBe(
        "Hammer",
      );
      const gift = await run("shared_carry", {
        act: "give",
        thingId: handle,
        toId: "beacon.master",
      });
      expect(gift.outcome.status).toBe("committed");
      expect(gift.look.inventory).toBeUndefined();
    }
    await replays();
    if (!hidden) {
      const mine = (await call("start_world", { entry: "invited" })).value;
      const friend = (await call("enter_world", { invitation: mine.invitation })).value;
      const play = async (action: object) =>
        (await call("play_act", { token: mine.token, action })).value.outcome;
      expect(await play({ kind: "carry", act: "pickup", thingId: "beacon.hammer" })).toMatchObject({
        status: "refused",
        reason,
      });
      const person =
        "Guest " + friend.personaId.slice("persona-guest-".length, "persona-guest-".length + 6);
      expect(await play({ kind: "whisper", personId: person, text: "Hello." })).toMatchObject({
        status: "committed",
      });
    }
  }
});
