// test-tier: 1
// test-seconds: 20
// test-claim: The keeper remembers the actor and target of fire changes and only a closed lid covers a lamp.
// test-reason: Exercises living commands through the private perception and episode journal.
import { expect, it } from "vitest";
import { chest, desk, fireSetup, jug, lamp, witness } from "./resident-witness.js";

it("remembers ignition, pouring and closing a lid only where seen", (ctx) =>
  witness(ctx, fireSetup, async ({ act, move, light, ignite, memories }) => {
    await move("pickup", lamp);
    await move("pickup", jug);
    await light();
    await ignite(desk);
    await act("pour", "visitor.commons", { action: { kind: "pour", objectId: jug, into: desk } });
    await move("placeInContainer", lamp);
    const saw = (key: string, action: string, target: string) => [
      "beacon.master",
      key,
      action,
      target,
      "persona-runtime",
    ];
    const prior = [
      saw("lit", "light", lamp),
      saw("ignite", "light", desk),
      saw("pour", "put out", desk),
    ];
    expect(await memories("lightAction")).toEqual(prior);
    await act("lid", "visitor.fasten", { target: chest });
    expect(await memories("lightAction")).toEqual([...prior, saw("lid", "cover", lamp)]);
  }));
