// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 25
// test-claim: Both guest transports list and perform living player acts as data without a model.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

const cart = "beacon.chest";
const load = "beacon.glass";
const left = {
  objectId: "beacon.axe-01",
  orders: [{ id: "hold", force: 5, protection: 2, ground: 0, cover: 0, tiredness: 0, supplies: 0 }],
};
const right = {
  objectId: "beacon.hammer",
  orders: [
    { id: "charge", force: 6, protection: 0, ground: 0, cover: 0, tiredness: 0, supplies: 0 },
  ],
};
const gameId = "game-1";
it("lists and commits plain acts in an app and a text program with models off", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const saving = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let skew = 0;
  const start = await guestWorlds(onTestFinished);
  const { world, call } = await start("data", true, undefined, {
    privateGameNow: () => Date.now() + skew,
    onGuestAction: async (step, key) => {
      if (step === "answer" && key === "writing-1" && !skew) {
        saving.resolve();
        await resume.promise;
      }
    },
    time: "play",
    modelsOff: true,
    stacks: { "axe-01": ["guard", 20], hammer: ["rider", 14] },
    clashes: [{ id: "plain", spaceId: "beacon.hall", left, right }],
    facts: [
      ["bears", 215000],
      ["mass", 40000],
      ["material", "oak"],
      ["moves", "rolled"],
      ["people", 1],
      ["propulsion", "drive"],
      ["riderMass", 70000],
      ["runsOn", ["road"]],
    ].map(([fact, value]) => ({ subject: cart, fact, value })),
    policy: (p) => ({
      livingOnly: true,
      carrying: true,
      notebook: true,
      entities: p.entities.map((e) =>
        e.id === "beacon.desk"
          ? { ...e, cover: "behind" }
          : [left.objectId, right.objectId].includes(e.id)
            ? { ...e, targetUses: ["strike"], visitorUses: ["strike"] }
            : e,
      ),
      mobility: {
        ...p.mobility!,
        archetypes: [
          { id: "beacon.glass-kind", mobility: "world" },
          ...p.mobility!.archetypes.map((a) =>
            a.id === "beacon.chest-kind" ? { ...a, mobility: "world" } : a,
          ),
        ],
      },
      games: [
        {
          id: "visits",
          name: "Visits",
          about: "Tell what happened.",
          players: { min: 1, max: 3 },
          start: { on: "world" },
          question: [{ ask: "Who arrived first?", answer: "person", event: "joined" }],
          endings: [
            {
              id: "told",
              name: "Told",
              how: "Give the account.",
              says: "The account holds.",
              result: "win",
              when: { is: "account-held" },
              world: "stops",
              carryover: { kind: "writing", space: "beacon.hall", maxLength: 8, keep: 1 },
            },
          ],
        },
      ],
    }),
  });
  const program = new Client({ name: "text", version: "1.0.0" });
  onTestFinished(() => program.close());
  await program.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", world.origin), {
      requestInit: { headers: { "Clockgrove-Program": world.owner.credential } },
    }),
  );
  for (const text of [false, true]) {
    const send = async (name: string, args: Record<string, unknown>) => {
      if (!text) return (await call(name, args)).value;
      const result = await program.callTool({ name, arguments: args });
      return JSON.parse((result.content as { text: string }[])[0]!.text);
    };
    const born = await send("play_start", text ? { guest: "reader" } : {});
    const { token, personaId } = born;
    expect(born.error).toBeUndefined();
    let current = born;
    const play = async (offer: object, input: object = {}, status = "committed") => {
      const form = ["sound", "game-account", "game-writing"].includes(Reflect.get(offer, "kind"));
      expect(form ? current.may.inputs : current.may.act).toContainEqual(offer);
      current = await send("play_act", { token, action: { ...offer, ...input } });
      expect(
        current.outcome,
        JSON.stringify([offer, current.outcome ?? current.error]),
      ).toMatchObject({ status });
    };
    const notes = await send("play_notebook", { token });
    const citation = notes.entries[0].eventId;
    await play({ kind: "shove", characterId: "beacon.master" });
    await play({ kind: "hide", target: "beacon.desk" });
    const fight = { kind: "amount-clash", id: "plain" };
    await play(fight, {}, "refused");
    expect(current.outcome.code).toBe("confirmation-required");
    await play(fight, { confirm: current.outcome.confirm });
    await play({ kind: "put", containerId: cart, objectId: load });
    expect(current.look.things).toContainEqual(
      expect.objectContaining({ id: load, container: expect.objectContaining({ id: cart }) }),
    );
    await play({ kind: "take-out", objectId: load, containerId: cart });
    await play({ kind: "put", containerId: cart, objectId: load });
    const tip = { kind: "brace", objectId: cart, exit: "north" };
    await play(tip);
    expect(current.outcome.fastening).toBe("tipped");
    expect(current.may.act).not.toContainEqual(tip);
    await play({ kind: "carry", act: "pickup", thingId: cart });
    expect(current.look.inventory).toContain(cart);
    await play(tip);
    expect(current.look.inventory ?? []).not.toContain(cart);
    expect(current.may.act).not.toContainEqual(tip);
    await play({ kind: "sound" }, { sound: "hum" });
    await play({ kind: "game-account", gameId }, { answers: [{ answer: personaId, citation }] });
    const writing = { kind: "game-writing", gameId };
    expect(current.may.inputs).toEqual([writing]);
    expect(current.may.act).toEqual([]);
    await play(writing, { text: "Too many words" }, "refused");
    expect(current.outcome.code).toBe("writing-refused");
    if (text) await play(writing, { text: "Lamp" });
    else {
      // Publication committed, but the holder stopped before saving the keyed answer.
      const args = { token, key: "writing-1", action: { ...writing, text: "Lamp" } };
      const interrupted = send("play_act", args);
      await saving.promise;
      skew = 6 * 60_000 + 1_000;
      try {
        current = await send("play_act", args);
      } finally {
        resume.resolve();
      }
      expect(current.outcome).toMatchObject({ status: "committed", text: "Writing left." });
      expect((await interrupted).outcome).toEqual(current.outcome);
      const other = await send("play_act", { ...args, key: "writing-2" });
      expect(other.outcome).toMatchObject({ status: "refused", code: "writing-refused" });
    }
    expect(current.may.act).toEqual([]);
  }
});
