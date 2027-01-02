// test-tier: 1 (30s)
// test-reason: Starts an installed package
// test-seconds: 1
// test-claim: Perception checks name unseen things and know a private guest as itself, and goal scoring credits a pending action only at the retry that settles it.
import { expect, it } from "vitest";

it("checks names at a sentence's end and knows a private guest as itself", async () => {
  const { checkPerception } = (await import(
    new URL("../src/perception-check.mjs", import.meta.url).href
  )) as { checkPerception: (input: unknown) => unknown[] };
  const vocabulary = [
    { id: "beacon.master", name: "Keeper" },
    { id: "beacon.hall", name: "Lighthouse hall" },
  ];
  const answer = (text: string) => ({ guestId: "guest-7", observation: text });
  const players = [
    {
      player: 1,
      runId: "run-1",
      personaId: null,
      calls: [
        {
          name: "play_look",
          answer: { people: [{ id: "guest-7", name: "you" }], place: { id: "beacon.hall" } },
        },
        { name: "play_act", answer: answer("You carry nothing.") },
        { name: "play_act", answer: answer("You can see beacon.master.") },
        { name: "play_act", answer: answer("A beacon.master.kind stands here.") },
      ],
    },
  ];
  expect(checkPerception({ vocabulary, players })).toEqual([
    {
      player: 1,
      runId: "run-1",
      call: 3,
      tool: "play_act",
      id: "beacon.master",
      name: "Keeper",
      field: "observation",
    },
  ]);
  // A guest no look listed is still caught by its public name, as by its id (#1869).
  const unseen = "persona-guest-4bdb351cd0b3e1e7";
  const shared = (personaId: string, calls: unknown[]) => ({
    player: personaId === unseen ? 3 : 2,
    runId: `run-${personaId}`,
    personaId,
    calls,
  });
  const told = [
    { name: "play_act", answer: { perceived: ["You hear Guest 4bdb35 nearby."] } },
    { name: "play_act", answer: { perceived: [`You hear ${unseen} nearby.`] } },
  ];
  const named = checkPerception({
    vocabulary,
    players: [shared("persona-guest-0a0a0a0a0a0a0a0a", told), shared(unseen, [])],
  });
  expect(named).toEqual([
    expect.objectContaining({ call: 1, id: unseen, name: "Guest 4bdb35" }),
    expect.objectContaining({ call: 2, id: unseen }),
  ]);
});

it("credits a pending action at the retry that settles it and never an unanswered call", async () => {
  const { goalProgress } = (await import(
    new URL("../src/goal-reach.mjs", import.meta.url).href
  )) as { goalProgress: (parts: unknown, calls: unknown[]) => unknown[] };
  const { oddActions } = (await import(
    new URL("../src/group-playtest.mjs", import.meta.url).href
  )) as { oddActions: (calls: unknown[]) => unknown[] };
  const pending = (retry: string) => ({
    outcome: { status: "pending", code: "owner_mailbox_timeout", retry },
  });
  const retry = (token: string, answer: unknown) => ({
    name: "play_act",
    input: { token: "guest-token", retry: token },
    answer,
    error: false,
  });
  const shared = [
    { name: "play_join", input: {}, answer: { personaId: "p-1" }, error: false },
    {
      name: "play_act",
      input: { action: { kind: "say", text: "Hello." } },
      answer: pending("r-say"),
      error: false,
    },
    { name: "play_act", input: { words: "Juggle." }, answer: pending("r-odd"), error: false },
    retry("r-say", { outcome: { status: "committed", text: "You said: Hello." } }),
    retry("r-odd", pending("r-odd-2")),
    retry("r-odd-2", { outcome: { status: "refused", code: "no", reason: "You cannot juggle." } }),
    {
      name: "play_act",
      input: { action: { kind: "wait" } },
      answer: {
        outcome: { status: "waited" },
        speech: [{ kind: "say", text: "Hi there.", speaker: { id: "p-2", name: "Ann" } }],
      },
      error: false,
    },
  ];
  // The world refused the juggling on its merits: a ruling.
  expect(goalProgress({ talk: true, odd: 1 }, shared)).toEqual([
    { part: "talk", met: true, call: 7 },
    { part: "odd", actions: 1, tried: 1, unruled: 0, met: true, call: 6 },
  ]);
  const juggled = { call: 3, text: "Juggle.", status: "refused", code: "no" };
  expect(oddActions(shared)).toEqual([{ ...juggled, reply: "You cannot juggle.", ruled: true }]);
  expect(goalProgress({ odd: 1 }, shared.slice(0, 5))).toEqual([
    { part: "odd", actions: 1, tried: 0, unruled: 1, met: false, call: null },
  ]);
  // The session ended before these results came: no wait, speech or attempt is credited.
  const cut = [
    { name: "play_act", input: { action: { kind: "wait" } }, answer: null, error: false },
    {
      name: "play_act",
      input: { action: { kind: "attempt", text: "Fly." } },
      answer: null,
      error: false,
    },
    { name: "play_act", input: { words: "Fly." }, answer: null, error: false },
  ];
  expect(goalProgress({ stay: 1, odd: 1 }, cut)).toEqual([
    { part: "stay", turns: 1, stayed: 0, met: false, call: null },
    { part: "odd", actions: 1, tried: 0, unruled: 0, met: false, call: null },
  ]);
  expect(oddActions(cut)).toEqual([]);
});
