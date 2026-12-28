// test-tier: 0
// test-seconds: 18
// test-claim: Town and private looks offer actual discoveries and audible sounds, and distinguish authored refusals.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("suggests informative senses and separates authored refusals", async ({ onTestFinished }) => {
  const hidden = new Map([
    ["beacon.hammer", "smell"],
    ["beacon.glass", "taste"],
    ["beacon.axe-01", "touch"],
    ["beacon.desk", "listen"],
  ]);
  const reason = "The breeze carries the scent away.";
  const { call } = await (await guestWorlds(onTestFinished))("senses", true, undefined, {
    policy: ({ entities }) => ({
      entities: entities.map((item) =>
        hidden.has(item.id)
          ? { ...item, name: "secret " + hidden.get(item.id), discoverBy: hidden.get(item.id) }
          : item,
      ),
      stateConditions: [{ entityId: "beacon.hammer", state: "found", dark: true, reason }],
    }),
  });
  for (const entry of ["play_join", "play_start"]) {
    const { token } = (await call(entry)).value;
    let answer = (await call("play_look", { token })).value;
    expect(JSON.stringify(answer.may)).not.toContain("secret ");
    expect(answer.may.refused).toEqual([{ kind: "smell" }]);
    expect(answer.may.act).not.toContainEqual({ kind: "smell" });
    const refusal = (await call("play_act", { token, action: answer.may.refused[0] })).value;
    expect(refusal.outcome).toMatchObject({ status: "refused", code: "state-condition", reason });
    for (const kind of ["listen", "touch", "taste"]) {
      const action = answer.may.act.find((item: { kind: string }) => item.kind === kind);
      expect(action).toEqual({ kind });
      answer = (await call("play_act", { token, action })).value;
      expect(answer.outcome).toMatchObject({
        status: "committed",
        found: [{ name: "secret " + kind }],
      });
      expect(answer.may.act).not.toContainEqual({ kind });
    }
  }
});
