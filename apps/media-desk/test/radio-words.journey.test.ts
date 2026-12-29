// test-tier: 0
// test-seconds: 4
// test-claim: The SDK's living turn speaks only perceived names and words in the final clip, and gives no voice a player's name.
import { decodeWorldLook, decodeWorldPerceptions } from "@clockgrove/client";
import { afterEach, expect, it } from "vitest";
import { closeRadioDesks, radioDesk } from "./radio-desk.js";

afterEach(closeRadioDesks);

it("speaks a place, refusal, turn notice and emote without their ids", async () => {
  const { calls, client, mixes } = await radioDesk();
  client.sound(true);
  const id = "visitor-object-12";
  const speaker = { id: "persona-guest-1234", name: "Ada", kind: "visitor" };
  const look = decodeWorldLook({
    ok: true,
    spaceId: "cave.hall",
    name: "Dry hall",
    description: "Welcome to cave.hall. Meet me at 6 p.m.",
    exits: [],
    entities: [{ id: "gate", name: "Gate", description: "Heavy." }],
    inventory: [id],
    carried: [{ id, name: "Key", description: "Small." }],
  });
  const perceived = decodeWorldPerceptions({
    items: [
      { category: "turn", text: "It is your turn in game-1." },
      { category: "emote", speech: { speaker, kind: "emote", text: `points at ${id}.` } },
      { category: "act", text: `${speaker.id} opens gate.` },
      {
        category: "say",
        speech: {
          speaker,
          kind: "say",
          text: `Bring supplies, e.g. rope. Take ${id} (${crypto.randomUUID()}).`,
        },
      },
    ],
  });
  const { play } = client.worldTurn({
    look,
    told: `You cannot drop ${id} (${crypto.randomUUID()}).`,
    perceived,
  });
  expect(await play).toMatchObject({ madeBy: "ai" });
  expect(mixes[0]?.parts.flatMap((part) => ("words" in part ? [part.words] : []))).toEqual([
    "Welcome to Dry hall. Meet me at 6 p.m.",
    "Here: Gate.",
    "You cannot drop Key.",
    "It is your turn.",
    "Ada points at Key.",
    "Ada opens Gate.",
    "Bring supplies, e.g. rope. Take Key.",
  ]);
  const asked = calls.flatMap((call) => (call.kind === "speech" ? [call.prompt] : []));
  expect(asked.slice(4, 6)).toEqual(["visitor points at Key.", "visitor opens Gate."]);
  expect(JSON.stringify(calls)).not.toMatch(/\bAda\b/u);
});
