// test-tier: 1
// test-seconds: 40
// test-claim: Typed and word acts sound the same, with a cue only for a changed light.
// test-reason: Private and town commands must carry their real receipts through the radio mix.
import { expect, it } from "vitest";
import {
  decodeBrowserScope,
  decodeVisitorCommandResult,
  decodeWorldLook,
  type VisitorAction,
  visitorRequest,
  worldTurnRecord,
} from "../../../packages/client/src/index.js";
import { RADIO } from "../../media-factory/test/radio-fixtures.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";
import { act } from "./guest-word-case.js";
import { recordedFactory } from "./recorded-factory.js";

const lamp = "beacon.glass";
const hammer = "beacon.hammer";
const chest = "beacon.chest";
const north = { target: "north" };
const bar = { objectId: "beacon.chair", targetId: chest };
const brace = { objectId: hammer, exit: "north" };
const choices = {
  "Light the glass.": act("light", { target: lamp }),
  "Put it out.": act("extinguish", { target: lamp }),
  "Undo the latch.": act("unfasten", north),
  "Close the latch.": act("fasten", north),
  "Force the desk.": act("force", { target: "beacon.desk" }),
  "Break through.": act("force", north),
  "Bar the chest.": act("bar", bar),
  "Prop the door.": act("brace", brace),
};

it("sounds typed and spoken fastenings and reports the light that changed", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { factory, mixes } = recordedFactory({
    radio: {
      ...RADIO,
      places: { "Lighthouse hall": { floor: "stone" } },
      things: { [hammer]: "iron" },
      acts: { fasten: { north: "hum" }, light: { [lamp]: "water" }, bar: { [chest]: "wind" } },
    },
  });
  const { call, world } = await start("acts", true, undefined, {
    ...factory,
    holdMediaTime: true,
    refereeScript: choices,
    time: "play",
    facts: [
      { subject: bar.objectId, fact: "mass", value: 5000 },
      { subject: bar.objectId, fact: "material", value: "oak" },
      { subject: bar.objectId, fact: "size", value: "armful" },
      { subject: hammer, fact: "mass", value: 1000 },
    ],
    policy: (policy) => ({
      livingOnly: true,
      // Keep the test on immediate receipts without advancing the world between cues.
      actLengths: {
        pickup: 0,
        light: 0,
        extinguish: 0,
        fasten: 0,
        unfasten: 0,
        brace: 0,
        bar: 0,
        force: 0,
      },
      allowedMedia: ["picture", "voice", "ambient_sound"],
      guestMedia: ["picture", "voice", "ambient_sound"],
      entities: policy.entities.map((item) =>
        item.id === lamp ? { ...item, light: { flame: true, heat: true } } : item,
      ),
      fastenings: [
        { id: "desk-latch", kind: "latch", on: { entityId: "beacon.desk" }, withstands: 60 },
        {
          id: "catch",
          kind: "latch",
          on: { spaceId: "beacon.hall", exit: "north" },
          withstands: 10,
        },
      ],
    }),
  });
  for (const typed of [true, false]) {
    const { token } = (await call(typed ? "play_start" : "play_join")).value;
    const play = async (words: keyof typeof choices, effects: string[]) => {
      const start = mixes.length;
      const { value } = await call("play_act", {
        token,
        ...(typed ? { action: choices[words].act } : { words }),
        turnMedia: "radio",
        presents: "sound",
      });
      expect(value.outcome, words).toMatchObject({ status: "committed" });
      if (value.clip)
        await expect
          .poll(
            async () =>
              (await call("play_look", { token, clip: value.clip, presents: "sound" })).value.clip,
          )
          .toBeUndefined();
      expect(
        mixes
          .slice(start)
          .filter((part) => part.role === "effect")
          .map((part) => part.name),
        words,
      ).toEqual(effects);
      return value.outcome;
    };
    expect(await play("Light the glass.", ["water."])).toMatchObject({
      lightChanged: true,
      performed: { kind: "light", target: lamp },
    });
    if (typed) {
      const { value } = await call("play_act", { token, action: choices["Light the glass."].act });
      expect(value.outcome).toMatchObject({ status: "refused", code: "light-unchanged" });
      expect(value.outcome).not.toHaveProperty("lightChanged");
    }
    await play("Undo the latch.", ["A door."]);
    await play("Close the latch.", ["hum."]);
    if (typed) {
      const held = await play("Force the desk.", []);
      expect(held.fastening).toBe("held");
      expect(held).not.toHaveProperty("performed");
    }
    await play("Break through.", ["A door."]);
    await play("Bar the chest.", ["wind."]);
    expect(
      (await call("play_act", { token, action: { kind: "carry", act: "pickup", thingId: hammer } }))
        .value.outcome.status,
    ).toBe("committed");
    await play("Prop the door.", ["Hammer falls on the stone floor."]);
    if (typed) continue;
    const scope = decodeBrowserScope(await guestScope(world.origin, token));
    const post = poster(world.origin);
    const perform = async (action: VisitorAction) => {
      const context = await post(
        "/v1/runtime/visitors/state",
        { remember: false, version: 1, ...scope },
        token,
      );
      const { body, commandId } = visitorRequest(
        scope,
        ((await context.json()) as { command: unknown }).command,
        action,
      );
      const response = await post("/v1/runtime/commands", body, token);
      const result = decodeVisitorCommandResult(
        await response.json(),
        action.kind === "referee" ? `${commandId}:act` : commandId,
        response.status,
      );
      const look = decodeWorldLook(
        await (await post("/v1/runtime/visitors/state", { version: 1, ...scope }, token)).json(),
      );
      return worldTurnRecord({ look, command: { action, result } }).performed;
    };
    expect(await perform({ kind: "referee", action: "Put it out." })).toEqual({
      kind: "extinguish",
      target: lamp,
    });
    expect(await perform({ kind: "sense", action: { kind: "light", target: lamp } })).toEqual({
      kind: "light",
      target: lamp,
    });
  }
});
