// test-tier: 1
// test-seconds: 35
// test-reason: Two visitors hear real radio and clip mixes across several fastening changes.
// test-claim: A witnessed opening or closing sounds once even when reversed before the next clip.

import { expect, it } from "vitest";
import { lighthouseWorld } from "./lighthouse-world.js";
import { recordedFactory } from "./recorded-factory.js";

it("sounds witnessed doors and lids once, including reversals and world openings", async () => {
  const target = "beacon.lamp";
  const { factory, inputs, results, mixes } = recordedFactory({ clips: true });
  await lighthouseWorld(
    "",
    async ({ whole: tool, answers, last }) => {
      const { token } = await tool("play_join", {});
      const other = await tool("play_join", {});
      const opened = await tool("play_act", {
        token,
        action: { kind: "unfasten", target: "north" },
      });
      expect(opened.outcome.status).toBe("committed");
      const radio = async () => {
        const start = mixes.length;
        const result = await tool("play_look", {
          token: other.token,
          turnMedia: "radio",
          presents: "sound",
        });
        const world = inputs.at(-1)!.world;
        if (result.clip) {
          await expect
            .poll(
              async () =>
                (
                  await tool("play_look", {
                    token: other.token,
                    clip: result.clip,
                    presents: "sound",
                  })
                ).clip,
            )
            .toBeUndefined();
        }
        return { world, effects: mixes.slice(start).filter(({ role }) => role === "effect") };
      };
      // A request the app cannot play produces no radio clip to carry the cue.
      const jobs = inputs.length;
      await tool("play_look", { token: other.token, turnMedia: "radio", presents: "text" });
      expect(inputs).toHaveLength(jobs);
      const witnessed = await radio();
      expect(witnessed.world.performed).toBeUndefined();
      expect(witnessed.effects).toMatchObject([{ name: "A door." }]);
      expect((await radio()).effects).toEqual([]);
      const closed = await tool("play_act", {
        token: other.token,
        action: { kind: "fasten", target: "beacon.larder" },
      });
      expect(closed.outcome, JSON.stringify(closed.outcome)).toMatchObject({
        status: "committed",
        fastening: "fastened",
      });
      await tool("play_look", { token });
      await tool("play_look", { token, turnMedia: "sound", presents: "sound" });
      expect(inputs.at(-1)).toMatchObject({ kind: "clip", door: true });
      expect(results.at(-1)!.transcript).toContainEqual(
        expect.objectContaining({ words: "A door." }),
      );
      expect(last.carried).toMatchObject({ type: "audio", mimeType: "audio/mpeg" });
      for (const kind of ["unfasten", "fasten"]) {
        const changed = await tool("play_act", {
          token: other.token,
          action: { kind, target: "beacon.larder" },
        });
        expect(changed.outcome.status).toBe("committed");
      }
      const clip = async (player: string) => {
        await tool("play_look", { token: player, turnMedia: "sound", presents: "sound" });
        expect(last.carried).toMatchObject({ type: "audio", mimeType: "audio/mpeg" });
        // A clip mixed before is delivered again. Its transcript tells which one this was.
        const [, words] = JSON.parse(answers.at(-1)!).content;
        expect(words.text).toContain("Clip transcript:");
        return words.text.match(/A door\./gu) ?? [];
      };
      expect(await clip(token)).toHaveLength(1);
      expect(await clip(token)).toEqual([]);
      // The world opens the tower lock at its word. Only the speaker is in the lit gallery.
      for (const action of [
        { kind: "carry", act: "pickup", thingId: target },
        { kind: "light", target },
        { kind: "go", exit: "north" },
        { kind: "say", text: "Seabird" },
      ]) {
        const turn = await tool("play_act", { token, action });
        expect(turn.outcome.status).toBe("committed");
      }
      expect(await clip(token)).toHaveLength(1);
      expect(await clip(other.token)).toEqual([]);
    },
    { holdMediaTime: true, factory, hum: true, effects: true, witnesses: true },
  );
}, 60_000);
