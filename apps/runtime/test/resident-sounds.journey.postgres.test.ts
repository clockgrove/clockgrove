// test-tier: 1
// test-seconds: 30
// test-claim: Residents remember only the sounds that start or stop in their room when a lamp
//   travels, its last oil is poured away and a burning desk turns to ash.
// test-reason: Player actions and timed fire must reach private episodes through the live journal.
import { decodeCanonicalNode } from "@clockgrove/application";
import { expect, it } from "vitest";
import { desk, lamp, witness } from "./resident-witness.js";
import { comeInAmounts } from "./visitor-fixture.js";

it("remembers sounds crossing a threshold and sources spent by pouring and fire", (ctx) =>
  witness(
    ctx,
    async (source) => {
      await comeInAmounts(source, { hammer: ["oil", 2] });
      source.manifest.elementClasses = [
        { material: "paper", class: "tinder", status: "confirmed" },
      ];
      source.manifest.facts = [
        { subject: desk, fact: "material", value: "paper", status: "confirmed" },
      ];
      const gallery = "beacon.gallery";
      const sound = (id: string) => ({
        id,
        description: id,
        radius: 0,
        stopped: "Gone.",
        returned: "Back.",
      });
      return {
        game: { fire: true },
        standingSounds: [
          { ...sound("tick"), entityId: lamp },
          { ...sound("hum"), spaceId: gallery, silentWhenBurningIn: [gallery] },
          { ...sound("creak"), entityId: desk },
        ],
      };
    },
    async ({ act, move, light, ignite, advance, memories, sql }) => {
      await move("pickup", lamp);
      await light();
      await act("north", "visitor.move", { exit: "north" });
      await act("south", "visitor.move", { exit: "south" });
      await ignite(desk);
      await act("divide", "visitor.commons", {
        action: { kind: "amount-divide", objectId: lamp, quantity: 1 },
      });
      const oil = await sql(
        "SELECT payload#>>'{fact,changes,0,payload,objectId}' FROM clockgrove.events WHERE command_id='divide' AND event_type='visitor.commons'",
      );
      await act("join-oil", "visitor.commons", {
        action: { kind: "amount-join", objectId: lamp, withObjectId: oil },
      });
      const listen = async (key: string) =>
        decodeCanonicalNode(await act(key, "visitor.sense", { action: { kind: "listen" } }));
      expect(await listen("empty")).toHaveProperty("value.sounds", ["creak"]);
      await advance(160000n);
      expect(await listen("ash")).toHaveProperty("value.sounds", []);
      const keeper = "beacon.master",
        pilot = "beacon.pilot";
      const hearing = (who: string, command: string, words: string) => [
        who,
        command,
        words,
        null,
        null,
      ];
      const stop = (who: string, command: string, what: string) =>
        hearing(who, command, `I heard a sound stop: ${what} Gone.`);
      const start = (who: string, command: string, what: string) =>
        hearing(who, command, `I heard a sound start again: ${what} Back.`);
      expect(await memories("standingSound")).toEqual([
        stop(keeper, "north", "tick"),
        start(keeper, "south", "tick"),
        stop(keeper, "join-oil", "tick"),
        stop(keeper, "advance160000", "creak"),
        start(pilot, "north", "tick"),
        stop(pilot, "north", "hum"),
        stop(pilot, "south", "tick"),
        start(pilot, "south", "hum"),
      ]);
    },
  ));
