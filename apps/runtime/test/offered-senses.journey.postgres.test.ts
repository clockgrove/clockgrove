// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 28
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
  const reason = "The flame masks the scent.";
  const { call } = await (await guestWorlds(onTestFinished))("senses", true, undefined, {
    policy: ({ entities }) => ({
      standingSounds: [
        {
          id: "mice",
          spaceId: "beacon.hall",
          radius: 0,
          silentWhenBurningIn: ["beacon.hall"],
          description: "Mice scratch.",
          stopped: "The scratching stops.",
          returned: "The scratching starts.",
        },
      ],
      entities: entities.map((item) =>
        hidden.has(item.id)
          ? {
              ...item,
              name: "secret " + hidden.get(item.id),
              ...(item.id === "beacon.desk" && { light: { flame: true, heat: true } }),
              discoverBy: hidden.get(item.id),
            }
          : item,
      ),
      stateConditions: [
        { entityId: "beacon.hammer", state: "found", actions: ["smell"], soundId: "mice", reason },
      ],
    }),
  });
  for (const entry of ["play_join", "play_start"]) {
    const { token } = (await call(entry)).value;
    let answer = (await call("play_look", { token })).value;
    expect(JSON.stringify(answer.may)).not.toContain("secret ");
    for (const kind of ["listen", "touch", "taste", "smell"]) {
      const action = answer.may.act.find((item: { kind: string }) => item.kind === kind);
      expect(action).toEqual({ kind });
      answer = (await call("play_act", { token, action })).value;
      expect(answer.outcome).toMatchObject({
        status: "committed",
        found: [{ name: "secret " + kind }],
      });
      if (kind === "listen") {
        expect(answer.may.act).toContainEqual({ kind });
        const light = { kind: "light", target: answer.outcome.found[0].id };
        expect(answer.may.act).toContainEqual(light);
        answer = (await call("play_act", { token, action: light })).value;
        expect(answer.outcome.status).toBe("committed");
        expect(answer.may.act).not.toContainEqual({ kind });
        expect(answer.may.refused).toEqual([{ kind: "smell" }]);
        expect(answer.may.act).not.toContainEqual({ kind: "smell" });
        const refusal = (await call("play_act", { token, action: answer.may.refused[0] })).value;
        expect(refusal.outcome).toMatchObject({
          status: "refused",
          code: "state-condition",
          reason,
        });
        answer = (
          await call("play_act", { token, action: { kind: "extinguish", target: light.target } })
        ).value;
        expect(answer.outcome.status).toBe("committed");
        expect(answer.may.refused).toBeUndefined();
        expect(answer.may.act).toContainEqual({ kind });
        continue;
      }
      expect(answer.may.act).not.toContainEqual({ kind });
    }
  }
});
