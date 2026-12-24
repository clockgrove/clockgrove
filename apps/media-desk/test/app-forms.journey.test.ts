// test-tier: 0
// test-seconds: 2
// test-claim: An app says in a real Settings read whether it presents choices and takes descriptions,
//  and nothing that names it; a picture from a real desk reaches an app that takes descriptions only
//  with one, and an app with each form, both or neither gets the same words, which carry every fact.
import { type ClientForm, decodeSettingsView } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { ALL, answer, deskAndWorld, turn } from "./allowed-world.js";

/** What the picture of the fixture answer shows, written out by hand. */
const FACTS = [
  ...["Lighthouse hall", "daylight", "north", "Chart gallery", "east", "Oil store", "Bo"],
  ...["Keeper", "Larder", "Cistern", "Desk", "Chair", "Chest", "Glass"],
];
const APPS: readonly (readonly ClientForm[] | undefined)[] = [
  ["choices"],
  ["descriptions"],
  ["choices", "descriptions"],
  undefined,
];

it("gives an app the forms it says it shows, and every app the same words", async () => {
  const world = await deskAndWorld(1_000_000);
  try {
    const read = async (fields: object) => {
      const response = await world.ask(ALL, fields);
      expect(response.status).toBe(200);
      return decodeSettingsView(await response.json());
    };
    const today = await read({ presents: "pictures" });
    expect("forms" in today).toBe(false);
    const words = JSON.stringify(answer);
    for (const fact of FACTS) expect(words).toContain(fact);

    for (const forms of APPS) {
      const said = forms === undefined ? {} : { forms };
      const settings = await read({ presents: "pictures", ...said });
      // The forms come back as said, and change nothing else the world gives.
      expect(settings).toEqual({ ...today, ...said, mediaPass: expect.any(String) });
      // `turn` checks that the answer in words is handed back unchanged.
      const { picture } = await turn(world.url, settings);
      for (const fact of FACTS) expect(picture?.alt).toContain(fact);

      // A picture that came without a description never reaches an app that takes them.
      world.draw.mockImplementationOnce((now, before) => {
        const made = world.pictures.picture(now, before);
        return typeof made === "string" ? made : { ...made, alt: " " };
      });
      const bare = await turn(world.url, settings);
      expect(bare.requests).toBe(1);
      if (forms?.includes("descriptions")) expect(bare.picture).toBeNull();
      else expect(bare.picture?.alt).toBe(" ");

      // An app that doesn't say it shows pictures gets words alone, whatever forms it names.
      const text = await read(said);
      expect(text.media.picture).toEqual({ allowed: false, reason: "client_cannot" });
      expect(await turn(world.url, text)).toEqual({ picture: null, requests: 0 });
    }
    expect("forms" in (await read({ forms: [] }))).toBe(false);

    // The read takes what an app can show and nothing that says which app it is.
    for (const fields of [
      { forms: ["some-app"] },
      { forms: ["choices", "choices"] },
      { forms: "choices" },
      { forms: ["choices"], app: "some-app" },
    ])
      expect((await world.ask(ALL, fields)).status).toBe(400);
  } finally {
    await world.close();
  }
});
