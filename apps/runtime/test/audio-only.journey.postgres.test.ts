// test-tier: 1
// test-seconds: 15
// test-claim: Paid audio without a painter offers no live art and draws unsupported requests without a charge.
// test-reason: Checks real tool discovery, visitor turns, rendered PNGs and PostgreSQL spending.

import { expect, it } from "vitest";
import { RADIO } from "../../media-factory/test/radio-fixtures.js";
import { lighthouseWorld } from "./lighthouse-world.js";
import { recordedFactory } from "./recorded-factory.js";
import { type Answer, wholeTurn } from "./whole-turn.js";

it("offers audio and drawings and draws instead of charging for live art", async () => {
  const { factory, inputs } = recordedFactory({ radio: RADIO, clips: true });
  const { paid } = factory.mediaFactory;
  const { sound, speech, check } = paid.making;
  await lighthouseWorld(
    "",
    async ({ client, whole: tool, answers, sql, post, live }) => {
      const { tools } = await client.listTools();
      for (const name of ["play_look", "play_act", "play_why"]) {
        const listed = tools.find((t) => t.name === name)!;
        expect(listed).toBeDefined();
        expect(JSON.stringify(listed)).not.toMatch(/\b(painting|strip|comic)\b/iu);
      }
      const { token } = await tool("play_join", { name: "Ada" });
      expect((await tool("play_look", { token, turnMedia: "available" })).available).toEqual([
        "pictures",
        "sound",
        "radio",
      ]);
      const scope = { version: 1, ...live.scope };
      const request = async (turnMedia: string) => {
        const response = await post(
          "/v1/runtime/visitors/turn",
          { scope, turnMedia, presents: "pictures" },
          token,
        );
        expect(response.status).toBe(200);
        return wholeTurn(
          (await response.json()) as Answer,
          async (clip) =>
            (
              await post(
                "/v1/runtime/visitors/turn",
                { scope, turnMedia: "radio", clip, presents: "pictures" },
                token,
              )
            ).json() as Promise<Answer>,
        );
      };
      const picture = await request("pictures");
      expect(picture[1]).toMatchObject({ type: "image", mimeType: "image/png" });
      const expected = [
        {
          type: "text",
          text: "This world uses drawings instead of live paintings.",
          _meta: { reason: "not-configured" },
        },
        ...picture,
      ];
      expect(await request("strip")).toEqual(expected);
      await tool("play_look", { token, turnMedia: "painting", presents: "pictures" });
      expect(JSON.parse(answers.at(-1)!).content.slice(1)).toEqual(expected);
      expect(inputs.every((input) => !input.making)).toBe(true);
      expect(
        await sql(
          "SELECT coalesce(sum(charged_microusd),0) FROM clockgrove.rerun_budgets WHERE purpose='media'",
        ),
      ).toBe("0");
    },
    {
      art: true,
      factory: {
        ...factory,
        mediaFactory: {
          ...factory.mediaFactory,
          paid: { ...paid, making: { sound, speech, check } },
        },
      },
    },
  );
});
