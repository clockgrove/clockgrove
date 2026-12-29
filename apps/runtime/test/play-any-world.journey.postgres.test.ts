// test-tier: 1
// test-seconds: 45
// test-claim: The play_* tools alone play one pack the same way as a town and as a private world:
//   enter, look, act in words, as data and ahead, play a hidden piece, recap, hint, why, games and leave, each answer
//   saying how time moves and what the player may do; an act is taken back alone, and once a friend agrees, only where
//   `may.undo` says so; a trusted program finds its guest by name.
// test-reason: What a player is told comes from the pack through the database to the tool's answer.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";
import { guestAct, mountPlayView, sceneText } from "../../../templates/play-view/index.js";
import { guestWorlds, scratch, type World } from "./guest-shared-world.js";

const HALL = "beacon.hall";
const GALLERY = "beacon.gallery";
const at = (space: string) => ({ is: "player-in", space });
const hint = (what: string) => ({
  nudge: `${what}: a nudge.`,
  pointer: `${what}: a pointer.`,
  answer: `${what}: the answer.`,
});
const RAMBLE = {
  id: "ramble",
  name: "Ramble",
  about: "See the lighthouse.",
  players: { min: 1, max: 2 },
  start: { on: "players" },
  atOnce: 2,
  score: { name: "Sights", points: [{ id: "up", worth: 2, when: at(GALLERY) }] },
  tests: [
    {
      id: "climb",
      act: { kind: "moved", spaceId: GALLERY },
      does: "Climb the stair.",
      good: { happens: true, words: "Up in a breath." },
      fair: { happens: true, words: "Up you go." },
      poor: { happens: false, words: "You slip back down." },
    },
  ],
  hints: [{ point: "up", ...hint("Up") }, hint("Home")],
  endings: [
    {
      id: "dark",
      name: "Dark",
      how: "The oil runs out.",
      says: "It is dark.",
      when: { is: "elapsed", ms: 3_600_000_000 },
      result: "neither",
    },
  ],
};

const SHELLS = {
  id: "shells",
  stream: "weather",
  pieces: ["one", "two", "three", "four"].map((id) => ({ id, name: "Shell" })),
  deal: 1,
  outside: "nothing",
};

type Call = World["call"];
const OWN = { moves: "own", running: expect.any(Boolean), speed: 1 };
const PLAY = { moves: "play", running: true };
/** Every answer says how time moves here, what this player may do now and whether acts are taken back. */
async function answered(
  call: Call,
  tool: string,
  args: Record<string, unknown>,
  time: object = OWN,
  undo: unknown = expect.any(Boolean),
) {
  const { error, value, text } = await call(tool, args);
  expect(error, `${tool}: ${text}`).toBe(false);
  expect(value.time, tool).toEqual(time);
  expect(value.may, tool).toEqual({
    act: expect.any(Array),
    ...(value.may.inputs && { inputs: expect.any(Array) }),
    undo,
  });
  return value;
}

/** One visit by two players, whichever kind of world they are in. */
async function visit({ call, client }: World, ada: string, ben: string, undo: boolean) {
  const play = (tool: string, args: Record<string, unknown> = {}, token = ada) =>
    answered(call, tool, { token, ...args }, OWN, undo && expect.any(Boolean));
  const seen = await play("play_look");
  expect(seen.look).toMatchObject({ place: { id: HALL }, people: [{ kind: "visitor" }] });
  expect(seen.look.condition).toBeUndefined();
  expect(seen.look.care).toBeUndefined();
  expect(seen.look.self).toBeUndefined();
  expect(
    seen.may.act
      .map(({ kind }: { kind: string }) => kind)
      .filter((kind: string) =>
        ["wear", "remove", "eat", "drink", "rest", "observe", "treat", "fatal"].includes(kind),
      ),
  ).toEqual([]);
  expect(seen.look.actions).toBeUndefined();
  expect(seen.may.inputs).toContainEqual({ kind: "say" });
  // The author's own recording may be played where visitors may bring none.
  expect(seen.may.act).toContainEqual({ kind: "play", target: "beacon.desk" });
  expect(seen.may.act).not.toContainEqual({ kind: "bring" });
  expect(seen.may.inputs).not.toContainEqual({ kind: "bring" });
  const go = seen.may.act.find(({ kind }: { kind: string }) => kind === "go");

  // Nothing of hers is there to take back until she has acted, and never in a town.
  expect(seen.may.undo).toBe(false);
  const marked = await play("play_act", { words: scratch });
  expect(marked.may.undo).toBe(undo);
  expect(marked.outcome).toMatchObject({ status: "committed" });

  // A tap sends one complete act through the guest's MCP connection.
  expect(seen.may.act).toContainEqual({ kind: "examine", target: "beacon.desk" });
  const createElement = (tag: string) =>
    Object.assign(new EventTarget(), { tag, type: "", textContent: "" });
  const buttons: ReturnType<typeof createElement>[] = [];
  const selected = mountPlayView(
    {
      ownerDocument: { createElement },
      replaceChildren() {
        buttons.length = 0;
      },
      append(button: ReturnType<typeof createElement>) {
        buttons.push(button);
      },
    },
    seen,
    guestAct(client, ada),
  );
  const desk = buttons.find(({ textContent }) => textContent === "Examine Desk");
  expect(desk).toMatchObject({ tag: "button", type: "button" });
  expect(buttons.map((button) => button.textContent)).toContain("Go north");
  desk!.dispatchEvent(new Event("click"));
  buttons[0]!.dispatchEvent(new Event("click"));
  const result = await selected;
  expect(buttons).toHaveLength(0);
  expect(result?.isError).not.toBe(true);
  const answer = JSON.parse((result!.content[0] as { text: string }).text);
  expect(answer.time).toEqual(OWN);
  expect(answer.may).toEqual({
    act: expect.any(Array),
    inputs: expect.any(Array),
    undo: undo && expect.any(Boolean),
  });
  expect(answer.outcome.examined).toMatchObject({
    targetId: "beacon.desk",
    text: expect.any(String),
  });
  expect(sceneText(answer, answer.outcome)).toBe(
    `${answer.outcome.examined.text}\n${seen.look.place.name}\n${seen.look.place.description}`,
  );
  // Time passes here by itself, so nobody is offered to sleep it away.
  expect(seen.may.act).not.toContainEqual({ kind: "sleep", minutes: 1 });

  // `may` says she holds a hidden piece, and only her look, marked for her alone, says which.
  const [piece] = seen.look.holding.pieces;
  expect(piece).toEqual({ id: expect.any(String), name: "Shell", private: true });
  const put = { kind: "play-piece", pieceId: piece.id };
  expect(seen.may.act).toContainEqual(put);
  const personId = seen.look.people[0].id;
  const misdirected = await client.callTool({
    name: "play_act",
    arguments: { token: ada, action: { ...put, personId } },
  });
  expect(misdirected.isError).toBe(true);
  expect(
    await call("shared_commons", { token: ada, kind: "play", pieceId: piece.id, personId }),
  ).toMatchObject({
    error: true,
    value: { status: 422, error: "invalid_tool_input", reason: "play does not take personId." },
  });
  expect((await play("play_look")).look.holding.pieces).toContainEqual(piece);
  const shown = await play("play_act", { action: put });
  expect(shown.outcome).toMatchObject({ status: "committed" });
  expect(shown.may.act).not.toContainEqual(put);

  // An act given ahead stands, as her own look tells her.
  const instruction = { kind: "wait", perception: "arrival" };
  expect(seen.may.inputs).toContainEqual({ kind: "stand" });
  const ahead = await play("play_act", { action: { kind: "stand", instruction } });
  expect(ahead).toMatchObject({
    outcome: { status: "committed" },
    look: { standing: { private: true, instruction } },
  });

  // The same key is the same act, once; and a player hears the other.
  const say = { action: { kind: "say", text: "Up we go." }, key: "once" };
  const said = await play("play_act", say);
  expect((await play("play_act", say)).outcome).toEqual(said.outcome);
  // A plot that is refused uses up nothing the player has yet to hear.
  const elsewhere = await call("play_look", { token: ben, plot: { plotId: "nowhere" } });
  expect(elsewhere).toMatchObject({ error: true, value: { error: "not-yours" } });
  const heard = await play("play_look", {}, ben);
  expect(heard.speech).toMatchObject([{ text: "Up we go." }]);
  expect(sceneText(heard).match(/“Up we go\.”/g)).toEqual(["“Up we go.”"]);
  const { eventIds } = heard.items.at(-1);
  const why = await play("play_why", { eventIds }, ben);
  expect(why.events).toMatchObject([{ eventId: eventIds[0] }]);
  expect((await play("play_why", {}, ben)).events).toEqual(why.events);

  const none = await play("play_hint");
  expect(none.outcome).toMatchObject({ status: "refused", code: "not-playing" });
  const start = { kind: "game-start", game: "ramble" };
  expect(seen.may.act).toContainEqual(start);
  const began = await play("play_act", { action: start });
  expect(began.outcome).toMatchObject({ status: "committed" });
  // What the rules of the game would refuse is not offered: it is started once, and nobody asked Ben.
  const gamesFor = (acts: { kind: string }[]) => acts.filter(({ kind }) => /^game-/u.test(kind));
  expect(gamesFor(began.may.act).map(({ kind }) => kind)).toEqual([
    "game-give-up",
    "game-agree",
    "game-invite",
  ]);
  expect(gamesFor((await play("play_recap", {}, ben)).may.act)).toEqual([start]);
  expect((await play("play_hint")).hint).toMatchObject({ level: "nudge", text: "Up: a nudge." });

  // A test of skill is offered in the game that has one, and a poor try leaves her where she was.
  const test = began.may.inputs.find(({ kind }: { kind: string }) => kind === "try");
  expect(test).toEqual({ kind: "try", gameId: expect.any(String) });
  expect(began.may.inputs).toContainEqual({ kind: "game-invite", gameId: test.gameId });
  const poor = { ...test, result: "poor", act: "go", exit: go.exit };
  const slipped = await play("play_act", { action: poor });
  expect(slipped).toMatchObject({
    outcome: { status: "committed", text: "You slip back down.", skill: { happens: false } },
    look: { place: { id: HALL } },
  });

  // An act `may` lists is an act play_act takes.
  const went = await play("play_act", { action: go });
  expect(went.look.place.id).toBe(GALLERY);
  const home = await play("play_hint", { level: "answer" });
  expect(home.hint).toMatchObject({ game: "Ramble", text: "Home: the answer." });
  const { playing } = await play("play_games");
  expect(playing).toMatchObject([{ game: { id: "ramble" }, players: [{ score: 2 }] }]);

  const recap = await play("play_recap");
  const [
    {
      endsWhen: [, gaveUp, agreed],
      ...current
    },
  ] = playing;
  expect(recap).toMatchObject({ look: { place: { id: GALLERY } }, games: [current] });
  expect(recap.games[0].endsWhen).toEqual([
    {
      by: "goal",
      who: "any",
      how: "The game ends when the clock reaches 3600000 seconds of play.",
      result: "neither",
      others: "neither",
    },
    {
      by: "giving-up",
      fewerThan: gaveUp.fewerThan,
      how: gaveUp.how,
      result: gaveUp.result,
      others: gaveUp.others,
    },
    {
      by: "agreeing",
      who: agreed.who,
      how: agreed.how,
      result: agreed.result,
      others: agreed.others,
    },
  ]);
  const { latest } = await play("play_recap", {}, ben);
  expect(latest).toContainEqual(expect.objectContaining({ eventIds }));

  // The notebook keeps who said what.
  const { entries } = await play("play_notebook", {}, ben);
  expect(entries).toContainEqual(expect.objectContaining({ kind: "told", said: "Up we go." }));

  if (undo) {
    expect(await call("shared_commons", { token: ada, kind: "undo", undoId: "old" })).toMatchObject(
      {
        error: true,
        value: { status: 422, error: "invalid_tool_input", reason: "undo does not take undoId." },
      },
    );
    expect((await play("play_look")).look.place.id).toBe(GALLERY);
  }
  const undone = await play("play_undo", { key: "back" });
  if (undo) {
    expect(undone).toMatchObject({
      outcome: { status: "committed", undone: { acts: 1 } },
      look: { place: { id: HALL } },
    });
    expect(recap.acts.at(-1)).toMatchObject({ kind: "go" });
    expect((await play("play_recap")).acts.at(-1)).toEqual(recap.acts.at(-2));
    // The same key takes back no second act.
    expect((await play("play_undo", { key: "back" })).outcome).toEqual(undone.outcome);
    // A friend who has acted since is asked first, and their yes takes both acts back.
    const speak = (text: string, token: string) =>
      play("play_act", { action: { kind: "say", text } }, token);
    await speak("Down again.", ada);
    await speak("Wait for me.", ben);
    const { undoId, ...asked } = (await play("play_undo")).outcome;
    expect(asked).toMatchObject({ status: "refused", code: "agreement-needed" });
    const question = (await play("play_look", {}, ben)).look.undo;
    expect(question).toMatchObject({ undoId, needsYou: true });
    const agreed = await play("play_undo", { undoId, answer: "agree" }, ben);
    expect(agreed.outcome).toMatchObject({ status: "committed", undone: { acts: 2 } });
  } else expect(undone.outcome).toMatchObject({ status: "refused", code: "not-private" });
  const left = await play("play_leave");
  expect(left).toMatchObject({ outcome: { status: "committed" }, may: { act: [] } });
  // A repeat answers as the first call did, and says what is open now: nothing, once they left.
  const repeated = await play("play_act", say);
  expect(repeated).toMatchObject({ outcome: said.outcome, may: { act: [] } });
  const mine = (await play("play_look", {}, ben)).may.act;
  return [seen.may.act, went.may.act, mine].map((acts) =>
    acts.map(({ kind }: { kind: string }) => kind),
  );
}

it("plays one pack as a town and as a private world with the same tools", {
  timeout: 240_000,
}, async () => {
  const start = await guestWorlds(onTestFinished);
  const media = { kind: "recording", transcript: "Wind, then a bell." } as const;
  const host = await start("town", true, undefined, {
    refereeScript: {
      "Up: a nudge.": { kind: "act", act: {}, answers: { first: "no" } },
      "Home: the answer.": { kind: "act", act: {}, answers: { first: "no" } },
    },
    time: "either",
    policy: ({ entities }) => ({
      notebook: true,
      steppedOutBody: "out",
      games: [RAMBLE],
      holdings: [SHELLS],
      entities: entities.map((thing) => (thing.id === "beacon.desk" ? { ...thing, media } : thing)),
    }),
  });

  const { world, call } = host;
  const [ada, ben] = [await answered(call, "play_join", {}), await answered(call, "play_join", {})];
  const town = await visit(host, ada.token, ben.token, false);

  const own = await answered(call, "play_start", { token: ben.token, key: "own" });
  expect(own.world.worldId).not.toBe(world.scope.worldId);
  const friend = await answered(call, "play_join", { invitation: own.invitation });
  expect(friend).toMatchObject({ as: "play", world: own.world });
  expect(await visit(host, own.token, friend.token, true)).toEqual(town);

  // Where time moves with play, every answer says so, and a player may let it pass.
  const timed = { token: ben.token, entry: "invited", time: "play", key: "timed" };
  const alone = await answered(call, "play_start", timed, PLAY);
  expect(alone.may.act).toContainEqual({ kind: "sleep", minutes: 1 });
  const nap = { token: alone.token, action: { kind: "sleep", minutes: 5 } };
  const slept = await answered(call, "play_act", nap, PLAY);
  expect(slept.outcome).toMatchObject({ status: "committed" });
  expect(slept.outcome.simulationTime).toEqual(expect.any(String));
  // Beside others it is held until each has given their word, at the door or by the same act.
  const joined = await answered(call, "play_join", { invitation: alone.invitation }, PLAY);
  expect(joined.skipQuestion).toContain("Use `sleep` with allowSkip");
  const { token } = joined;
  const together = (await answered(call, "play_look", { token }, PLAY)).may.act;
  expect(together).toContainEqual({ kind: "sleep", minutes: 1 });
  const held = await answered(call, "play_act", nap, PLAY);
  expect(held.outcome.waitingFor).toEqual([joined.personaId]);
  const word = { token, action: { kind: "sleep", allowSkip: true } };
  expect((await answered(call, "play_act", word, PLAY)).outcome.allowSkip).toBe(true);
  expect((await answered(call, "play_act", nap, PLAY)).outcome.waitingFor).toBeUndefined();

  // One who only stepped out sees nothing, and may still do what brings them back.
  const out = await answered(call, "play_leave", { token, stepOut: true }, PLAY);
  expect(out.outcome).toMatchObject({ status: "committed" });
  const kindsOf = (acts: { kind: string }[]) => acts.map(({ kind }) => kind);
  expect(kindsOf(out.may.act)).toEqual(expect.arrayContaining(["wait", "sleep"]));
  expect(kindsOf(out.may.inputs)).toEqual(expect.arrayContaining(["say", "stand"]));
  for (const seen of ["look", "go", "whisper"]) expect(kindsOf(out.may.act)).not.toContain(seen);
  expect(kindsOf((await answered(call, "play_games", { token }, PLAY)).may.inputs)).toContain(
    "say",
  );
  const back = { token, action: { kind: "say", text: "Back." } };
  const returned = await answered(call, "play_act", back, PLAY);
  expect(returned).toMatchObject({
    outcome: { status: "committed" },
    look: { place: { id: HALL } },
  });
  expect(kindsOf(returned.may.act)).toContain("go");
  // A friend steps them out as well, and one who leaves for good may do nothing.
  const peer = { token: alone.token, peer: joined.personaId };
  await answered(call, "play_leave", peer, PLAY);
  expect(kindsOf((await answered(call, "play_games", { token }, PLAY)).may.inputs)).toContain(
    "say",
  );
  await answered(call, "play_act", back, PLAY);
  expect((await answered(call, "play_leave", { token }, PLAY)).may.act).toEqual([]);

  // Someone new gets their token before a start they could repeat, so a repeat is the same world.
  const nobody = await call("play_start", { key: "mine" });
  expect(nobody).toMatchObject({ error: true, value: { error: "token-needed" } });
  const mine = { token: nobody.value.token, key: "mine" };
  const begun = await answered(call, "play_start", mine);
  expect((await answered(call, "play_start", mine)).world).toEqual(begun.world);

  // The starter left during the visit. Only the friend can invite the watcher now.
  expect(await call("play_invite", { token: own.token, kind: "watch" })).toMatchObject({
    error: true,
    value: { status: 403, error: "not-yours" },
  });
  const { invitation } = await answered(call, "play_invite", {
    token: friend.token,
    kind: "watch",
  });
  const watcher = await answered(call, "play_join", { invitation });
  expect(watcher.as).toBe("watch");
  expect((await answered(call, "play_recap", { token: watcher.token })).games).toEqual([]);
  const waited = { token: watcher.token, action: { kind: "wait" } };
  expect((await answered(call, "play_act", waited)).may.act).toMatchObject([{ kind: "wait" }]);
  expect(await call("play_act", { token: watcher.token, words: "Hi.", retry: "x" })).toMatchObject({
    error: true,
    value: { error: "invalid_tool_input" },
  });

  // A trusted program keeps its own name for a guest and no token.
  const program = async (credential: string, args: Record<string, unknown>) => {
    const client = new Client({ name: "program", version: "1.0.0" });
    onTestFinished(() => client.close());
    const requestInit = { headers: { "Clockgrove-Program": credential } };
    const url = new URL("/mcp", world.origin);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit }));
    const result = await client.callTool({ name: "play_join", arguments: args });
    return JSON.parse((result.content as { text: string }[])[0]!.text);
  };
  const { owner, player } = world;
  const first = await program(owner.credential, { guest: "cleo" });
  const same = await program(owner.credential, { guest: "cleo" });
  const others = [
    await program(owner.credential, { guest: "dana" }),
    await program(player.credential, { guest: "cleo" }),
  ];
  expect(first.personaId).toMatch(/^persona-guest-/u);
  expect(same.personaId).toBe(first.personaId);
  expect(new Set([first, ...others].map(({ personaId }) => personaId)).size).toBe(3);
  expect(await program(ada.token, { guest: "cleo" })).toMatchObject({
    status: 401,
    error: "untrusted-host",
  });
});
