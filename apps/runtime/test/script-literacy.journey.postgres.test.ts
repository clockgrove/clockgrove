// test-tier: 1
// test-seconds: 18
// test-claim: A visitor learns a script by reading, demonstration, practice or telling and can tell only the message.
// test-reason: The installed facts, private guest answers and lasting lessons meet in the PostgreSQL visitor path.
import { expect, it } from "vitest";
import { guestWorlds, visitor } from "./guest-shared-world.js";

it("keeps a cipher separate from the message a reader tells", async ({ onTestFinished }) => {
  const chair = "beacon.chair";
  const desk = "beacon.desk";
  const words = "The tide turns at midnight";
  const second = "The inlet is safe";
  const cipher = { id: "cipher", name: "harbour hand" };
  const runes = { id: "runes", name: "old runes" };
  const { call } = await (await guestWorlds(onTestFinished))("literacy", true, undefined, {
    time: "play",
    facts: [
      { subject: chair, fact: "script", value: cipher.name },
      { subject: chair, fact: "writing", value: words },
      { subject: desk, fact: "script", value: runes.name },
      { subject: desk, fact: "writing", value: second },
    ],
    policy: ({ spaces }) => ({
      spaces: spaces.map((room) =>
        room.id !== "beacon.hall"
          ? room
          : {
              ...room,
              exits: room.exits.map((exit) =>
                exit.name === "north"
                  ? { ...exit, destinationLesson: cipher.id }
                  : { ...exit, showsDestination: true },
              ),
            },
      ),
      knowHow: [
        {
          ...cipher,
          opens: [],
          readsScript: cipher.name,
          readIn: ["beacon.chest"],
          teaching: "shown",
        },
        {
          ...runes,
          opens: [],
          readsScript: runes.name,
          workedOutBy: { kind: "act", act: "pickup" },
        },
      ],
    }),
  });
  const join = async () => (await call("shared_join")).value;
  const a = await join();
  const b = await join();
  const run = async (token: string, tool: string, args = {}) =>
    (await call(tool, { token, ...args })).value;
  const examine = async (token: string, target = chair) =>
    (await run(token, "shared_examine", { target })).outcome.examined;
  const act = async (token: string, args: object) =>
    (await run(token, "shared_commons", args)).outcome;
  const read = (token: string, objectId: string) => act(token, { kind: "read", objectId });
  const teach = (knowHow: string) => act(a.token, { kind: "teach", knowHow, to: b.personaId });
  const look = (token: string) => run(token, "shared_look");
  const wood = {
    fact: "material",
    value: "wood",
    senses: ["sight", "touch", "smell"],
    words: "It is made of wood.",
  };
  const unreadable =
    "A high-backed oak chair. It is made of wood. There is writing here you cannot read.";
  expect(await examine(b.token)).toMatchObject({ text: unreadable, facts: [wood] });
  const refused = await run(b.token, "shared_commons", { kind: "read", objectId: chair });
  expect(refused.outcome).toMatchObject({
    status: "refused",
    code: "know-how",
    reason: "There is writing here you cannot read.",
  });
  expect(JSON.stringify(refused)).not.toContain(words);
  expect((await look(b.token)).knowHow).toEqual([]);
  expect(await read(a.token, "beacon.chest")).toMatchObject({ learned: [cipher.id] });
  const examined = (await run(a.token, "shared_examine", { target: chair })).outcome;
  expect(examined.examined).toMatchObject({
    facts: [
      wood,
      { fact: "writing", value: words, words: `It reads: “${words}”`, senses: ["sight"] },
    ],
  });
  const note = { id: expect.stringMatching(/^writing-/), name: "a written message" };
  expect((await look(a.token)).knowHow).toEqual([
    { ...cipher, source: "read", by: "Chest" },
    { ...note, source: "read", by: "Chair", writing: words },
  ]);
  expect(JSON.stringify(await look(b.token))).not.toContain(words);
  const id = (await look(a.token)).knowHow[1].id;
  expect(examined.learned).toEqual([id]);
  expect((await run(a.token, "shared_examine", { target: chair })).outcome).not.toHaveProperty(
    "learned",
  );
  expect(await act(b.token, { kind: "teach", knowHow: id, to: a.personaId })).toMatchObject({
    status: "refused",
    code: "not-known",
  });
  expect(await teach(id)).toMatchObject({ status: "committed" });
  const told = { ...note, id, source: "told", by: visitor(a.personaId).name, writing: words };
  expect((await look(b.token)).knowHow).toEqual([told]);
  expect(await examine(b.token)).toMatchObject({ text: unreadable, facts: [wood] });
  const store = { id: "east", to: "beacon.store", name: "Oil store" };
  const gallery = { id: "north", to: "beacon.gallery", name: "Chart gallery" };
  expect((await look(a.token)).exits).toEqual([gallery, store]);
  expect((await look(b.token)).exits).toEqual([{ id: "north" }, store]);
  await teach(cipher.id);
  expect((await look(b.token)).exits).toEqual([gallery, store]);
  expect((await examine(b.token)).text).toContain(words);
  expect(JSON.stringify(await examine(a.token, desk))).not.toContain(second);
  await run(a.token, "shared_carry", { act: "pickup", thingId: "beacon.hammer" });
  expect((await look(a.token)).knowHow).toContainEqual({
    ...runes,
    source: "worked-out",
    by: { act: "pickup" },
  });
  const { learned } = await read(a.token, desk);
  expect(learned).toEqual([note.id]);
  expect(learned[0]).not.toBe(id);
  expect((await look(a.token)).knowHow).toContainEqual({
    ...note,
    id: learned[0],
    source: "read",
    by: "Desk",
    writing: second,
  });
  expect((await examine(a.token, desk)).text).toContain(second);
  expect(JSON.stringify(await look(b.token))).not.toContain(second);
  await teach(runes.id);
  expect((await look(b.token)).knowHow).toEqual([
    { ...cipher, source: "shown", by: visitor(a.personaId).name },
    { ...runes, source: "told", by: visitor(a.personaId).name },
    told,
  ]);
  expect((await examine(b.token, desk)).text).toContain(second);
});
