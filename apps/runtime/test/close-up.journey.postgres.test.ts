// test-tier: 1
// test-reason: Starts a database and the recorded media command
// test-seconds: 20
// test-claim: Crowded looks keep the full drawing and share only a verified, affordable painting of the selected neighbours.

import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { pictureSettings } from "../../../infra/media-factory.js";
import { command } from "../../media-factory/src/command.js";
import type { RuntimeScope } from "../src/types.js";
import { type WorldMedia, worldTurn } from "../src/world-media.js";
import { worldMediaStore } from "../src/world-media-store.js";
import { holdMediaTime } from "./media-time.js";
import { art, recordedFactory } from "./recorded-factory.js";
import { withClient } from "./world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("draws the whole and shares a checked close-up in three crowded packs", async () => {
  holdMediaTime();
  const readings: string[] = [];
  const { factory, inputs } = recordedFactory({ readings });
  const { look: ink, files, paid } = factory.mediaFactory;
  await runNativeWorldOwnerJourney("fixture/reference", async (owner) => {
    let allowance = 2000000;
    let permitted = true;
    let paints = 0;
    const retained: Promise<unknown>[] = [];
    let reading = "";
    const media: WorldMedia = {
      settings: { paid },
      store: (scope) =>
        worldMediaStore((run) => withClient(owner.fixture.environment, run), scope, allowance),
      retain: (start) => {
        const job = start();
        retained.push(job);
        return job;
      },
      service: {
        async fetch(url, init) {
          const input = Buffer.from(String(init?.body));
          // Keep the full drawing warm within the close-up's remaining turn time.
          if (String(url).endsWith("/draw"))
            return new Response(new Uint8Array(await command("draw", [input])));
          paints++;
          if (!JSON.parse(input.toString()).qualifiedReader) readings.push(art.readings.board);
          readings.push(reading);
          const frame = await factory.mediaCommand("paint", input, {
            gatewayKey: randomUUID(),
            signal: new AbortController().signal,
          });
          return new Response(new Uint8Array(frame));
        },
      },
    };
    const bill = () =>
      owner.sql("SELECT charged_microusd FROM clockgrove.rerun_budgets WHERE purpose='media'");
    for (const [place, noun, weather, state] of [
      ["Harbour market", "Stall", "Fog", "Open"],
      ["Bridge", "Officer", "Storm", "On watch"],
      ["Village", "Plot", "Sunshine", "Sown"],
    ] as const) {
      const crew = place === "Bridge";
      const id = (n: number) => "s" + String(n).padStart(2, "0");
      const name = (n: number) => noun + " " + n;
      const subjects = Array.from({ length: 18 }, (_, i) => ({
        id: id(i),
        name: name(i),
        description: noun,
      }));
      const first = place === "Harbour market";
      const look = {
        ...ink,
        places: {
          [place]: ink.places["Lighthouse hall"],
          ...(place === "Village" && {
            Meadow: { ...ink.places["Chart gallery"], at: [60, 300] },
            "Oil store": ink.places["Oil store"],
          }),
        },
        facts: ["sky", "condition", "light"],
        ...(first && { backdropLettering: { "place.daylight": ["Harbour Stores"] } }),
        spots: Object.fromEntries(
          subjects.map(({ id }, i) => [id, [first ? -16 + i * 5 : -180 + i * 30, 24]]),
        ),
        pieces: {
          ...ink.pieces,
          ...Object.fromEntries(
            subjects.map(({ id }) => [(crew ? "person:" : "thing:") + id, ink.pieces.thing]),
          ),
        },
      };
      media.settings = { paid, files, look, ...pictureSettings(look, files) };
      const fact = (subject: string, fact: string, words: string) => ({
        subject,
        fact,
        words,
        value: words,
        senses: ["sight"],
      });
      const answer = {
        ...art.cave[0],
        living: true,
        light: "ambient",
        inventory: [] as { id: string; name: string; description: string }[],
        look: {
          ok: true,
          name: place,
          description: place,
          entities: crew ? [] : subjects,
          exits:
            place === "Village"
              ? [
                  { name: "east", destination: "Oil store", to: "store" },
                  { name: "west", destination: "Meadow", to: "meadow" },
                ]
              : [],
        },
        people: crew ? subjects.map(({ id, name }) => ({ id, name, kind: "inhabitant" })) : [],
        visibleFacts: [
          fact("here", "sky", weather),
          ...(crew ? [fact("here", "light", "Dim")] : []),
          fact(id(0), "condition", state),
          fact(id(9), "condition", "Hidden from the detail"),
        ],
      };
      const selected = first ? [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] : [0, 1, 2, 3];
      const form = (selected: number[], heldBy: Record<number, string> = {}) =>
        JSON.stringify({
          light: crew ? "dark" : "daylight",
          pieces: [
            { kind: "place", words: place, states: crew ? ["Dim", weather] : [weather] },
            ...(first ? [{ kind: "way", words: "Harbour Stores" }] : []),
            ...(place === "Village" ? [{ kind: "way", words: "Meadow" }] : []),
            ...selected.map((i) => ({
              kind: crew ? "person" : "thing",
              words: name(i),
              holder: heldBy[i],
              ...(i === 0
                ? { states: [state] }
                : i === 9
                  ? { states: ["Hidden from the detail"] }
                  : {}),
            })),
          ],
        });
      reading = form(selected);
      const ask = async (holder: string, focus = first ? [] : [id(0)], view = answer) => {
        const send = () =>
          worldTurn(
            media,
            {
              scope: owner.scope as RuntimeScope,
              holder,
              answer: { ...view, guestId: holder },
              focus: crew ? [] : focus,
              ...(crew && { lastAct: { targetId: id(0) } }),
              ...(!first && {
                shelfPrivacy: {
                  personal: true,
                  personas: [],
                  things: [],
                  privateSubjects: [{ handle: id(9) }],
                },
              }),
              grant: async () => ({ allowed: ["picture"], granted: permitted ? ["picture"] : [] }),
              presents: "pictures",
              automatic: false,
              story: async () => [],
            },
            "painting",
          );
        let { content } = await send();
        await Promise.all(retained);
        if (content.some((b) => b.type === "text" && b.text.includes("still painting")))
          ({ content } = await send());
        return content;
      };
      const start = paints;
      const result = await ask("one");
      expect(result.map((b) => (b.type === "text" ? b.text : b.type))).toEqual([
        expect.stringContaining("Picture description:"),
        "image",
        expect.stringContaining("Close-up of part of the place"),
        "image",
        expect.stringContaining("You carry:"),
      ]);
      const [whole, , detail] = result;
      if (whole?.type !== "text" || detail?.type !== "text")
        throw new Error("Missing descriptions");
      expect(whole.text).toContain(name(9));
      expect(whole.text).toContain(name(17));
      for (const n of selected) expect(detail.text).toContain(name(n));
      expect(detail.text).not.toContain(name(first ? 17 : 9));
      for (const words of [state, weather]) expect(detail.text).toContain(words);
      const job = inputs.find((input) => input.making && input.answer.look.name === place)!;
      expect(job.closeUp.frame).toEqual([first ? 198 : 34, 225]);
      if (!first) expect(detail.text).not.toContain("Hidden from the detail");
      const sent = job.answer;
      expect((crew ? sent.people : sent.look.entities).map((s: { id: string }) => s.id)).toEqual(
        selected.map(id),
      );
      const charged = await bill();
      expect(Number(charged)).toBeGreaterThan(0);
      const shared = await ask("two", undefined, {
        ...answer,
        inventory: [{ id: "key", name: "Brass key", description: "Private inscription" }],
      });
      expect(shared[3]).toEqual(result[3]);
      expect(result.at(-1)).toMatchObject({ _meta: { facts: { carried: [] } } });
      expect(shared.at(-1)).toMatchObject({
        text: expect.stringContaining("You carry: Brass key."),
        _meta: { facts: { carried: ["Brass key"] } },
      });
      expect(JSON.stringify(shared.at(-1))).not.toContain("Private inscription");
      expect(await bill()).toEqual(charged);
      expect(paints).toBe(start + 1);
      if (first) {
        // The same names in a whole painting require the uncropped references.
        const wholeLook = await ask("three", [], {
          ...answer,
          look: { ...answer.look, entities: subjects.slice(0, 13) },
        });
        expect(wholeLook[1]?.type).toBe("image");
        expect(inputs.filter((input) => input.making).at(-1)).not.toHaveProperty("closeUp");
        expect(wholeLook[0]).not.toEqual(
          expect.objectContaining({ text: expect.stringContaining("Close-up") }),
        );
      }
      if (first) {
        expect(paints).toBe(start + 2);
        // The focused item needs two distant holders. With one slot left, skip 10 and its holder.
        const holders = new Map([
          [0, 16],
          [16, 17],
          [10, 15],
        ]);
        const entities = subjects.map((subject, i) => {
          const parent = holders.get(i);
          return parent === undefined
            ? subject
            : { ...subject, container: { id: id(parent), name: name(parent) } };
        });
        const expected = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 16, 17];
        reading = form(expected, { 0: "Stall 16", 16: "Stall 17" });
        const nested = await ask("one", [id(0)], { ...answer, look: { ...answer.look, entities } });
        expect(nested[3]?.type).toBe("image");
        expect(
          inputs
            .filter((input) => input.making)
            .at(-1)
            ?.answer.look.entities.map((item: { id: string }) => item.id),
        ).toEqual(expected.map(id));

        // Focus the first held token at y=280. The fifth sits at 224, the sixth at 210.
        const stackLook = { ...look, spots: { [id(0)]: [-16, 24] } };
        media.settings = { paid, files, look: stackLook, ...pictureSettings(stackLook, files) };
        const stack = subjects.map((subject, i) => {
          const parent = i === 2 ? 1 : 0;
          return i === 0
            ? subject
            : { ...subject, container: { id: id(parent), name: name(parent) } };
        });
        reading = form([0, 1, 2, 3, 4, 5], {
          1: name(0),
          2: name(1),
          3: name(0),
          4: name(0),
          5: name(0),
        });
        const stacked = await ask("one", [id(1)], {
          ...answer,
          look: { ...answer.look, entities: stack },
        });
        const crop = inputs.filter((input) => input.making).at(-1)?.closeUp;
        expect(crop.frame).toEqual([198, 211]);
        expect(crop.spots).toEqual({
          s00: [-16, 24],
          s01: [-16, 10],
          s02: [-16, -4],
          s03: [-16, -18],
          s04: [-16, -32],
          s05: [-16, -46],
        });
        expect(stacked[3]?.type).toBe("image");
        expect(stacked[2]).toEqual(
          expect.objectContaining({ text: expect.not.stringContaining(name(6)) }),
        );
      }
      if (place !== "Village") continue;
      expect(detail.text).toContain("Meadow");
      expect(detail.text).not.toContain("Oil store");
      permitted = false;
      expect((await ask("two")).some((b) => b.type === "image")).toBe(false);
      permitted = true;
      allowance = 0;
      expect(await ask("three", [])).toContainEqual(
        expect.objectContaining({ text: expect.stringContaining("none left for now") }),
      );
      expect(paints).toBe(start + 1);
      allowance = 2000000;
      reading = form([3, 4, 5, 6, 7, 8, 9]).replace(weather, "Wrong");
      const failed = await ask("three", [id(6)]);
      expect(failed.map((b) => (b.type === "text" ? b.text : b.type))).toEqual([
        expect.stringContaining("verify"),
        expect.stringContaining(name(17)),
        "image",
      ]);

      // Without artwork the plain map still paints the subset that fits.
      media.settings = { paid };
      // The focused plot, first 111 handles and Meadow fill the 4096-byte form.
      const plots = Array.from({ length: 114 }, (_, i) => ({
        id: "plot" + String(i).padStart(3, "0"),
        name: name(i),
        description: noun,
      }));
      const included = [...Array.from({ length: 111 }, (_, i) => i), 113];
      reading = form(included);
      const plain = await ask("four", ["plot113"], {
        ...answer,
        visibleFacts: [
          fact("here", "sky", weather),
          fact("plot000", "condition", state),
          fact("plot009", "condition", "Hidden from the detail"),
        ],
        look: {
          ...answer.look,
          entities: plots,
          exits: answer.look.exits.slice(1),
        },
      });
      expect(plain[3]?.type).toBe("image");
      expect(plain[2]).toEqual(
        expect.objectContaining({ text: expect.stringContaining("Meadow") }),
      );
      expect(inputs.filter((input) => input.making).at(-1)?.answer.look.entities).toEqual(
        included.map((i) => plots[i]),
      );
    }
  });
});
