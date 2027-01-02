// test-tier: 0
// test-seconds: 1
// test-claim: Living residents keep their own starting lesson origins and teach what they know.

import { decodeOpaqueId } from "@clockgrove/contracts";
import { characterHolder, personIn } from "@clockgrove/domain";
import { decideTeaching } from "@clockgrove/kernel";
import { buildWorldPack, decodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { createSimulatorPackPorts, seedGenesis } from "../src/index.js";
import { sha256Hex } from "./fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "./fixtures/visitor-world.js";
import { editVisitorPolicy } from "./fixtures/winnability.js";

it("keeps starting causes separate from what a resident teaches", async () => {
  const source = await buildVisitorWorldSource(true, false, true);
  const actorId = "beacon.pilot";
  const keeperId = "beacon.master";
  const lesson = {
    id: "locks",
    name: "opening locks",
    opens: [{ use: "open", targetId: "beacon.desk" }],
  };
  await editVisitorPolicy(source, ({ bringing: _bringing, ...policy }) => ({
    ...policy,
    knowHow: [
      { ...lesson, learnedBy: [{ actorId, cause: "read" }] },
      {
        id: "letters",
        name: "harbour letters",
        readsScript: "harbour hand",
        opens: [],
        learnedBy: [
          { actorId, cause: "worked-out" },
          { actorId: keeperId, cause: "taught" },
        ],
      },
      {
        id: "charts",
        name: "reading charts",
        readsScript: "chart hand",
        opens: [],
        knownBy: [actorId],
      },
    ],
  }));
  const ports = { sha256: sha256Hex };
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error(JSON.stringify(built.error));
  const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
  if (!seeded.ok) throw new Error(JSON.stringify(seeded.error));
  const state = seeded.value.bundle.state;
  const pilot = characterHolder(decodeOpaqueId(actorId, "ObjectId"));
  const keeper = characterHolder(decodeOpaqueId(keeperId, "ObjectId"));
  expect(personIn(state, pilot)?.knowHow).toEqual(["charts", "letters", "locks"]);
  expect(personIn(state, pilot)?.startingLessons).toEqual([
    { id: "letters", cause: "worked-out" },
    { id: "locks", cause: "read" },
  ]);
  expect(personIn(state, keeper)?.startingLessons).toEqual([{ id: "letters", cause: "taught" }]);
  const path = "policies/visitors.json";
  const policy = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
  const room = "beacon.gallery";
  expect(
    decideTeaching(policy, state, { person: keeper, spaceId: room }, "locks", pilot),
  ).toMatchObject({ ok: false, code: "not-known" });
  expect(
    decideTeaching(policy, state, { person: pilot, spaceId: room }, "locks", keeper),
  ).toMatchObject({
    ok: true,
    events: [
      {
        type: "person.learned",
        payload: {
          person: keeper,
          knowHow: "locks",
          by: { kind: "taught", teacher: pilot },
          source: "told",
        },
      },
    ],
  });
  expect(() =>
    parseVisitorPolicy({
      ...policy,
      entities: policy.entities.map((entity) =>
        entity.id === keeperId ? { ...entity, toolUses: ["strike"] } : entity,
      ),
    }),
  ).toThrow(/a resident cannot be a tool/);
  const learnedBy = [{ actorId, cause: "read" }];
  expect(() =>
    parseVisitorPolicy({ ...policy, knowHow: [{ ...lesson, knownBy: [actorId], learnedBy }] }),
  ).toThrow(/each starting learner once/);
  expect(() =>
    parseVisitorPolicy({
      ...policy,
      knowHow: [{ ...lesson, learnedBy: [{ actorId, cause: "guessed" }] }],
    }),
  ).toThrow(/expected taught, read or worked-out/);
});
