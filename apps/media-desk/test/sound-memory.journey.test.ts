// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 8
// test-claim: A witness's attributed clip uses the owner's shelf and budget and only the selected hearing.
import { readdir } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import { closeRadioDesks, radioDesk } from "./radio-desk.js";

afterEach(closeRadioDesks);

it("plays an attributed memory and a window of one hearing, keeping words past budget", async () => {
  const { client, mixes, calls, post, kept } = await radioDesk();
  client.sound(true);
  const memory = {
    witness: "Ada",
    effect: "knocking",
    distance: 1,
    bearing: "west",
    lengthMs: 2000,
  } as const;
  const source = { memory, claim: "I heard knocking.", record: { id: "private" } };
  const clip = await client.memory(source);
  expect(clip).toMatchObject({ type: "audio/mpeg", audio: expect.any(String) });
  expect(clip?.transcript.at(-1)).toMatchObject({
    start: 0,
    end: 2,
    name: "Ada’s memory of knocking, faintly, from west.",
  });
  expect(mixes[0]?.parts[0]).toMatchObject({ pan: -1, distanceM: 2 });
  expect(JSON.stringify(calls)).not.toMatch(/Ada|private/);
  const stored = await readdir(kept, { recursive: true });
  const again = await radioDesk({ kept });
  again.client.sound(true);
  expect(await again.client.memory(source)).toEqual(clip);
  expect(again.calls).toHaveLength(0);
  expect(again.mixes).toHaveLength(1);
  const { witness, ...cue } = memory;
  const review = await client.review(
    {
      actor: witness,
      sounds: [
        { ...cue, at: 0 },
        { ...cue, at: 2500 },
        { ...cue, at: 4000 },
      ],
    },
    2000,
    4000,
  );
  expect(review?.transcript.slice(1)).toEqual([
    { start: 0.5, end: 2, name: "Ada’s memory of knocking, faintly, from west." },
  ]);
  expect(
    (
      await post("/ambience", {
        memory: { witness, lengthMs: 2000, sounds: [{ ...cue, at: 0, maker: "private" }] },
      })
    ).status,
  ).toBe(400);
  const tail = await client.review({ actor: witness, sounds: [{ ...cue, at: 0 }] }, 1000, 3000);
  expect(tail?.transcript.at(-1)).toEqual({
    start: 0,
    end: 1,
    name: "Ada’s memory of knocking, faintly, from west.",
  });
  expect((await readdir(kept, { recursive: true })).sort()).toEqual(stored.sort());
  const spent = await radioDesk({ budget: 0 });
  spent.client.sound(true);
  expect(await spent.client.memory(source)).toEqual({
    told: expect.any(String),
    transcript: [{ start: 0, end: 2, name: "Ada’s memory of knocking, faintly, from west." }],
  });
  expect(spent.calls).toHaveLength(0);
});
