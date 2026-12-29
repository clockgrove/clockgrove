// test-tier: 1 (30s)
// test-reason: Starts a server
// test-seconds: 2
// test-claim: An app says in a real Settings read whether it presents choices and takes descriptions,
//  and nothing that names it; a picture from a real desk reaches an app that takes descriptions only
//  with one, and an app with each form, both or neither gets the same words, which carry every fact.
import { type PrivateGameAnswer } from "@clockgrove/client";
import { type ClientForm, decodeSettingsView, type SettingsView } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { ALL, answer, before, deskAndWorld, turn } from "./allowed-world.js";
import { MediaDeskPictures } from "./media-pictures.js";

/** What the picture of the fixture answer shows, written out by hand. */
const FACTS = [
  ...["Lighthouse hall", "daylight", "north", "Chart gallery", "east", "Oil store", "Bo"],
  ...["Keeper", "Larder", "Cistern", "Desk", "Chair", "Chest", "Glass"],
];
/** What it shows of the change since the answer before: these things went, and nothing else changed. */
const GONE = ["Hammer"];
const APPS: readonly (readonly ClientForm[] | undefined)[] = [
  ["choices"],
  ["descriptions"],
  ["choices", "descriptions"],
  undefined,
];

/** The fixture's two turns as one app plays them: both answers in words, and the second's picture. */
async function play(url: string, settings: SettingsView) {
  const client = new MediaDeskPictures({ deskUrl: url });
  client.useSettings(settings);
  const first = client.turn(before);
  await first.picture;
  const second = client.turn(answer, before);
  return { was: first.answer, now: second.answer, picture: await second.picture };
}

/** The names of the things an answer's words put in view. */
const inView = ({ look }: PrivateGameAnswer) =>
  look.ok ? look.entities.map(({ name }) => name) : [];

/** Every fact of the picture, read from the words alone: the scene now, and what went since. */
function expectFactsInWords({ was, now }: { was: PrivateGameAnswer; now: PrivateGameAnswer }) {
  const words = JSON.stringify(now);
  for (const fact of FACTS) expect(words).toContain(fact);
  const left = inView(now);
  expect(inView(was).filter((name) => !left.includes(name))).toEqual(GONE);
}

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

    for (const forms of APPS) {
      const said = forms === undefined ? {} : { forms };
      const settings = await read({ presents: "pictures", ...said });
      // The forms come back as said, and change nothing else the world gives.
      expect(settings).toEqual({ ...today, ...said });
      const fixture = { ...settings, mediaPass: await world.recorded.worldPass("picture") };
      const shown = await play(world.url, fixture);
      const drawing = world.draw.mock.results.at(-1)?.value;
      if (!drawing || typeof drawing === "string") throw Error("expected a desk drawing");
      expect(shown.picture?.svg).toBe(drawing.svg);
      for (const fact of FACTS) expect(shown.picture?.alt).toContain(fact);
      expect(shown.picture?.alt).toContain(`no longer in view: ${GONE.join(", ")}`);
      expectFactsInWords(shown);

      // A picture that came without a description never reaches an app that takes them.
      world.draw.mockImplementationOnce((now, before) => {
        const made = world.pictures.picture(now, before);
        return typeof made === "string" ? made : { ...made, alt: " " };
      });
      const bare = await turn(world.url, fixture);
      expect(bare.requests).toBe(1);
      if (forms?.includes("descriptions")) expect(bare.picture).toBeNull();
      else expect(bare.picture?.alt).toBe(" ");

      // An app that doesn't say it shows pictures gets words alone, whatever forms it names.
      const text = await read(said);
      expect(text.media.picture).toEqual({ allowed: false, reason: "client_cannot" });
      expect(await turn(world.url, text)).toEqual({ picture: null, requests: 0 });
      const told = await play(world.url, text);
      expect(told.picture).toBeNull();
      expectFactsInWords(told);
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
