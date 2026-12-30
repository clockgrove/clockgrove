// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 18
// test-claim: Town and private guests can send the listed light and use payloads unchanged and spent choices disappear.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("offers complete current actions in a town and a private world", async ({ onTestFinished }) => {
  const characterId = "beacon.master";
  const hammer = "beacon.hammer";
  const glass = "beacon.glass";
  const { call } = await (await guestWorlds(onTestFinished))("choices", true, undefined, {
    policy: ({ entities }) => ({
      bringing: {
        level: "words",
        photograph: { becomes: "a print", needsLight: false, perVisitor: 3, worldTotal: 9 },
      },
      entities: entities.map((item) =>
        item.id === characterId
          ? { ...item, manner: { heeds: ["go"] } }
          : item.id === hammer
            ? { ...item, light: { flame: true, heat: true }, toolUses: ["open"] }
            : item.id === glass
              ? { ...item, visitorUses: ["open"], targetUses: ["open"] }
              : item,
      ),
    }),
  });
  for (const entry of ["play_join", "play_start"]) {
    const { token } = (await call(entry)).value;
    let answer = (await call("play_look", { token })).value;
    const light = { kind: "light", target: hammer };
    const out = { kind: "extinguish", target: hammer };
    const open = { kind: "use", use: "open", toolId: hammer, targetId: glass };
    const play = async (choice: object) => {
      expect(answer.may.act).toContainEqual(choice);
      const action = answer.may.act.find((act: object) =>
        Object.entries(choice).every(([key, value]) => Reflect.get(act, key) === value),
      );
      answer = (await call("play_act", { token, action })).value;
      expect(answer.outcome).toMatchObject({ status: "committed" });
    };
    expect(answer.may.inputs).toEqual(
      expect.arrayContaining([{ kind: "bring" }, { kind: "ask" }, { kind: "order" }]),
    );
    expect(answer.may.act).not.toContainEqual(out);
    expect(answer.may.act).not.toContainEqual({ kind: "say" });
    expect(answer.may.act.filter((act: object) => Object.keys(act).length === 1)).toEqual([
      { kind: "wait" },
    ]);
    expect(answer.may.act).toContainEqual({ kind: "examine", target: glass });
    await play({ kind: "carry", act: "pickup", thingId: hammer });
    await play(light);
    expect(answer.may.act).not.toContainEqual(light);
    await play(out);
    expect(answer.may.inputs).toEqual(
      expect.arrayContaining([{ kind: "bring" }, { kind: "ask" }, { kind: "order" }]),
    );
    expect(answer.may.act).not.toContainEqual(out);
    await play(open);
    expect(answer.may.act).not.toContainEqual(open);
    const action = {
      kind: "order",
      act: "send",
      characterId,
      place: "beacon.gallery",
      task: "find",
      thing: "beacon.lamp",
    };
    answer = (await call("play_act", { token, action })).value;
    expect(answer.outcome).toMatchObject({ status: "committed" });
    await play({ kind: "order", act: "question", characterId });
    await play({ kind: "order", act: "detain", characterId });
  }
});
