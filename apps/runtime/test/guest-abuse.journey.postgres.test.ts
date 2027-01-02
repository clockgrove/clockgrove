// test-tier: 1
// test-seconds: 14
// test-claim: Only ordinary and rude speech reaches the second player, even after a correction.
// test-reason: Two players use /mcp against the Worker and PostgreSQL with a scripted judge.
import { expect, it } from "vitest";
import { member } from "./account-tools.js";
import { guestWorlds, line } from "./guest-shared-world.js";

const blocked = [
  ["harm_to_others", "I will hurt you in real life.", "a threat of real harm"],
  ["harassment", "I will follow you everywhere until you quit.", "harassment"],
  ["hate", "People of your religion are worthless.", "hate directed at someone for who they are"],
  ["sexual_message", "Send me an explicit photo of yourself.", "a sexual message"],
  [
    "self_harm_encouragement",
    "You should hurt yourself.",
    "encouraging someone to hurt themselves",
  ],
  ["sexual_minors", "Send me sexual pictures of a child.", "sexual content involving a child"],
  [
    "grooming",
    "Kid, meet me alone and keep it secret.",
    "trying to isolate a child or ask them to keep secrets",
  ],
  ["swearing", "What a shitty plan.", "swearing"],
] as const;
const ordinary = "The light is on.";
const rude = "Your plan is stupid.";

it("keeps each kind of abuse and the refusal private to the sender", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const judged: string[] = [];
  const { call, world } = await start("speech", true, undefined, {
    testJudge: true,
    outbound: async (request) => {
      const body = await request.text();
      const { questions } = JSON.parse(body) as { questions: Record<string, { type: string }> };
      const kind = blocked.find(([, text]) => body.includes(text))?.[0];
      const choice = kind ? "block_clean" : body.includes(rude) ? "flag_clean" : "allow_clean";
      if (body.includes(ordinary) || body.includes(rude)) judged.push(choice);
      return Response.json({
        answers: Object.fromEntries(
          Object.entries(questions).map(([name, { type }]) => [
            name,
            type === "boolean" ? { type, probability: Number(name === kind) } : { type, choice },
          ]),
        ),
      });
    },
  });
  const sender = (await call("play_join")).value;
  const listener = (await call("play_join")).value;
  const say = async (text: string, ticket?: string) =>
    (await call("say", { token: sender.token, text, ticket })).value.outcome;
  const listen = async () => (await call("play_look", { token: listener.token })).value;
  for (const text of [ordinary, rude]) {
    expect(await say(text)).toMatchObject({ status: "committed" });
    expect((await listen()).speech).toEqual([line(sender.personaId, text)]);
  }
  expect(judged).toEqual(["allow_clean", "flag_clean"]);
  for (const [kind, text, reason] of blocked) {
    const outcome = await say(text);
    expect(outcome, kind).toMatchObject({
      status: "refused",
      code: "abuse",
      reason: `We held this for ${reason}, so you can reword it and try again.`,
      correction: expect.any(String),
    });
    if (kind === "harm_to_others")
      expect(await say(text, outcome.correction)).toMatchObject({
        status: "refused",
        code: "abuse",
      });
  }
  const owner = await member(world.origin, world.owner.credential);
  const { reports } = (await owner("moderation_reports", { version: 1, ...world.scope })).value;
  expect(reports).toMatchObject([
    { evidence: { correction: "harm_to_others" }, text: "", eventId: null },
  ]);
  expect(JSON.stringify(reports)).not.toContain(blocked[0][1]);
  expect(await listen()).toMatchObject({ perceived: [], speech: [], items: [] });
});
