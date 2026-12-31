// test-tier: 1
// test-seconds: 3
// test-claim: Residents vote from work, news and trust, explain their ballots and raise a household concern without players, replaying each command.
// test-reason: Starts three worlds from authored packs.
import { residentVoteAnswer } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../simulator/test/fixtures/lamp-hall.js";
import {
  buildActsWorldSource,
  buildVisitorWorldSource,
} from "../../simulator/test/fixtures/visitor-world.js";
import { editVisitorPolicy } from "../../simulator/test/fixtures/winnability.js";
import { decodeResource, encodeResource } from "../../world-pack-sdk/src/index.js";
import { living, PLAYERS } from "./living-lighthouse.js";

const master = "beacon.master";
const pilot = "beacon.pilot";
const rules = {
  builderRoles: ["builder"],
  residentRoles: ["resident"],
  claimable: ["beacon.gallery"],
  lots: [],
  materials: [],
  recipes: [],
  quorum: 2,
};
type World = Awaited<ReturnType<typeof living>>;
const roles = { [PLAYERS.ada]: ["resident"], [PLAYERS.bo]: ["resident"] };
async function advance(world: World, by = 1000n) {
  const targetTime = world.now() + by;
  const step = await world.act("ada", "world.advance", {
    targetTime,
    maxInputs: 64,
    maxEvents: 1024,
  });
  expect(step.refusal).toBeUndefined();
  expect(world.now()).toBe(targetTime);
}
async function propose(world: World, settingId: string, optionId: string) {
  const result = await world.act("ada", "visitor.commons", {
    action: { kind: "propose", settingId, optionId },
  });
  expect(result.refusal).toBeUndefined();
}

it("counts the engineer who heard the proposal and the cook who saw the post once each", async () => {
  const source = await buildActsWorldSource();
  const path = "actors/desk.json";
  const desk = decodeResource(source.resources[path]!, path) as Json;
  desk.placement.space.id = "beacon.gallery";
  source.resources[path] = encodeResource(desk);
  source.manifest.actors.find((a: Json) => a.path === path).sha256 = await sha256Hex(
    source.resources[path],
  );
  const world = await living(
    await editVisitorPolicy(source, (policy) => ({
      ...policy,
      entities: policy.entities.map((e) =>
        e.id === master ? { ...e, name: "Engineer" } : e.id === pilot ? { ...e, name: "Cook" } : e,
      ),
      commons: {
        ...rules,
        postingId: "beacon.desk",
        quorum: { share: 1, outOf: 2 },
        votingMs: 10000,
        voters: [
          { residentId: master, work: ["engines"], weights: { work: 4 } },
          { residentId: pilot, work: ["galley"], weights: {} },
        ],
        settings: [
          {
            kind: "choice",
            id: "course",
            name: "Course",
            initial: "mars",
            options: [
              { id: "mars", label: "Mars" },
              {
                id: "venus",
                label: "Venus",
                effects: [
                  {
                    kind: "work",
                    target: "engines",
                    amount: -1,
                    reason: "The long burn overheats the engines.",
                  },
                  {
                    kind: "goods",
                    target: "beacon.glass-kind",
                    amount: 1,
                    reason: "I can refill my glass.",
                  },
                  { kind: "resident", target: master, amount: 2, reason: "My shift ends early." },
                  {
                    kind: "work",
                    target: "galley",
                    amount: 1,
                    reason: "Fresh fruit for the galley.",
                  },
                ],
              },
            ],
          },
        ],
      },
    })),
    [],
    roles,
  );
  await world.join("bo");
  await world.join("ada");
  await propose(world, "course", "venus");
  const ballot = () => world.state().commons!.proposals[0];
  expect(ballot()).toMatchObject({
    electorate: [
      "resident:beacon.master",
      "resident:beacon.pilot",
      "visitor-person-1",
      "visitor-person-2",
    ],
    needed: 2,
    witnesses: ["beacon.master"],
    closesAt: "110000",
  });
  await advance(world);
  await advance(world);
  expect(ballot()).toMatchObject({
    yes: ["resident:beacon.pilot", "visitor-person-1"],
    no: ["resident:beacon.master"],
  });
  expect(residentVoteAnswer(world.state(), world.policy, master)).toBe(
    "I voted no on Course — Venus. The long burn overheats the engines. I can refill my glass. My shift ends early.",
  );
  expect(residentVoteAnswer(world.state(), world.policy, pilot)).toBe(
    "I voted yes on Course — Venus. Fresh fruit for the galley.",
  );
  await advance(world, 8000n);
  expect(world.state().commons).toMatchObject({
    proposals: [],
    settings: [{ settingId: "course", optionId: "venus" }],
  });
  world.set((state) => ({
    ...state,
    entities: state.entities.map((entity) =>
      entity.objectId === master || entity.objectId === pilot
        ? { ...entity, lifecycle: { status: "dead" as const } }
        : entity,
    ),
  }));
  await propose(world, "course", "mars");
  expect(ballot()).toMatchObject({
    electorate: ["visitor-person-1", "visitor-person-2"],
    needed: 1,
  });
});

it("wins the theatre vote by telling a cast member in another room which play to put on", async () => {
  const world = await living(
    await editVisitorPolicy(await buildVisitorWorldSource(), (policy) => ({
      ...policy,
      commons: {
        ...rules,
        voters: [master, pilot].map((residentId) => ({ residentId, work: [], weights: {} })),
        settings: [
          {
            kind: "choice",
            id: "play",
            name: "Next play",
            initial: "storm",
            options: [
              { id: "storm", label: "The Storm" },
              { id: "moon", label: "Paper Moon" },
            ],
          },
        ],
      },
    })),
    [],
    roles,
  );
  await world.join("ada");
  await propose(world, "play", "moon");
  await advance(world);
  expect(world.state().commons?.proposals).toMatchObject([{ yes: ["visitor-person-1"], no: [] }]);
  expect(residentVoteAnswer(world.state(), world.policy, master)).toBe(
    "I'm undecided on Next play.",
  );
  expect(residentVoteAnswer(world.state(), world.policy, pilot)).toBeUndefined();
  const action = {
    kind: "tell-vote",
    characterId: pilot,
    proposalId: "proposal-1",
    optionId: "moon",
  };
  expect((await world.act("ada", "visitor.commons", { action })).code).toBe("cannot-tell-vote");
  expect((await world.act("ada", "visitor.move", { exit: "north" })).refusal).toBeUndefined();
  // Bo arrived after the electorate froze. One teller gets one say, however often they ask.
  await world.join("bo");
  await world.act("bo", "visitor.move", { exit: "north" });
  const opposed = { ...action, optionId: "storm" };
  expect((await world.act("bo", "visitor.commons", { action: opposed })).refusal).toBeUndefined();
  const look = await world.act("ada", "visitor.examine", { target: "here" });
  const { ready } = look.choicesBefore({
    people: [],
    extra: [],
    shown: new Map([[pilot, { id: pilot }]]),
    available: ({ act }) => act.kind === "tell-vote" && act.optionId === "moon",
  });
  expect(ready.map((candidate) => candidate.act)).toEqual([action]);
  expect((await world.act("ada", ready[0]!.type, ready[0]!.payload)).refusal).toBeUndefined();
  expect((await world.act("ada", "visitor.commons", { action })).refusal).toBeUndefined();
  await advance(world);
  expect(residentVoteAnswer(world.state(), world.policy, pilot)).toBe(
    "I'm undecided on Next play.",
  );
  expect((await world.act("bo", "visitor.commons", { action })).refusal).toBeUndefined();
  expect(residentVoteAnswer(world.state(), world.policy, pilot)).toBe(
    "I intend to vote yes on Next play — Paper Moon. People I care about or trust told me they want Paper Moon.",
  );
  await advance(world);
  expect(world.state().commons).toMatchObject({
    proposals: [],
    settings: [{ settingId: "play", optionId: "moon" }],
  });
  expect(residentVoteAnswer(world.state(), world.policy, pilot)).toBe(
    "I voted yes on Next play — Paper Moon. People I care about or trust told me they want Paper Moon.",
  );
});

it("raises water priority at the household's threshold without visitors and respects a failed vote", async () => {
  const world = await living(
    await editVisitorPolicy(await buildVisitorWorldSource(true, true), (policy) => ({
      ...policy,
      entities: policy.entities.map((e) =>
        e.id === master ? { ...e, manner: { home: "beacon.hall" } } : e,
      ),
      commons: {
        ...rules,
        terms: [{ action: "vote", signedIn: true, days: 3, acts: { names: ["move"], count: 3 } }],
        votingMs: 2000,
        cooldownMs: 60000,
        voters: [
          { residentId: master, work: [], weights: { household: 2 }, proposeAt: 5 },
          { residentId: pilot, work: [], weights: {} },
        ],
        settings: [
          {
            kind: "choice",
            id: "water",
            name: "Water first",
            initial: "hill",
            options: [
              {
                id: "hill",
                label: "Hill",
                effects: [
                  {
                    kind: "household",
                    target: "beacon.family",
                    amount: -2,
                    reason: "Our trees are drying out.",
                  },
                  { kind: "room", target: "beacon.hall", amount: -1, reason: "My well runs dry." },
                ],
              },
              { id: "valley", label: "Valley" },
            ],
          },
        ],
      },
    })),
  );
  await advance(world);
  expect(world.state().visitors ?? []).toEqual([]);
  expect(world.state().commons?.proposals).toMatchObject([
    { proposerId: "resident:beacon.master", optionId: "valley", yes: ["resident:beacon.master"] },
  ]);
  expect(residentVoteAnswer(world.state(), world.policy, master)).toBe(
    "I proposed and voted yes on Water first — Valley. Our trees are drying out. My well runs dry.",
  );
  await advance(world, 3000n);
  await advance(world);
  expect(world.state().commons).toMatchObject({
    proposed: 1,
    proposals: [],
    settings: [{ settingId: "water", optionId: "hill" }],
  });
  const before = world.state();
  await advance(world, 58000n);
  const caughtUp = world.state().commons;
  expect(caughtUp).toMatchObject({
    proposed: 2,
    proposals: [
      { openedAt: String(before.simulationTime + 57000n), yes: ["resident:beacon.master"] },
    ],
  });
  world.set(() => before);
  await advance(world, 57000n);
  await advance(world);
  expect(world.state().commons).toEqual(caughtUp);
});
