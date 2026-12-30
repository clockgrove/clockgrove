// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 6
// test-claim: Only participants see a way request. The helper sees the exit they hold until release.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("tells only the participants which way is held until letting go", async ({ onTestFinished }) => {
  const world = await (await guestWorlds(onTestFinished))("ways", true, undefined, {
    policy: (policy) => ({
      spaces: policy.spaces.map((space) =>
        space.id === "beacon.hall"
          ? {
              ...space,
              exits: [
                ...space.exits,
                { name: "rope", to: "beacon.gallery", way: { steady: true } },
              ],
            }
          : space,
      ),
    }),
  });
  const join = async (name: string) => (await world.call("play_join", { name })).value;
  const ada = await join("Ada"),
    bo = await join("Bo"),
    cy = await join("Cy");
  const look = async (token: string) => (await world.call("shared_look", { token })).value;
  const commons = async (token: string, kind: string, fields = {}) =>
    (await world.call("shared_commons", { token, kind, ...fields })).value;
  const request = { help: "steady", exit: "rope", personId: ada.personaId };
  expect(
    (await commons(ada.token, "steady", { exit: "rope", personId: bo.personaId })).outcome,
  ).toMatchObject({ status: "committed" });
  const actions = [{ kind: "let-go" }];
  expect((await look(ada.token)).wayHelp).toEqual([
    { ...request, actions, personId: bo.personaId, personName: "Bo", state: "waiting" },
  ]);
  expect((await look(bo.token)).wayHelp).toEqual([
    {
      ...request,
      actions: [
        { kind: "accept", ...request },
        { kind: "decline", ...request },
      ],
      personName: "Ada",
      state: "asked",
    },
  ]);
  expect((await look(cy.token)).wayHelp).toBeUndefined();
  expect((await commons(bo.token, "accept", request)).outcome).toMatchObject({
    status: "committed",
  });
  expect((await look(bo.token)).wayHelp).toEqual([
    { ...request, actions, personName: "Ada", state: "helping" },
  ]);
  expect((await look(cy.token)).wayHelp).toBeUndefined();
  expect((await world.call("play_look", { token: ada.token })).value.look.wayHelp).toEqual([
    { ...request, actions, personId: bo.personaId, personName: "Bo", state: "ready" },
  ]);
  expect(
    (await world.call("shared_go", { token: ada.token, exit: "rope" })).value.outcome,
  ).toMatchObject({ status: "committed", placeId: "beacon.gallery" });
  const after = await look(bo.token);
  expect(after.wayHelp).toEqual([{ ...request, actions, personName: "Ada", state: "helping" }]);
  expect(after.people ?? []).not.toContainEqual(expect.objectContaining({ id: ada.personaId }));
  expect((await look(ada.token)).wayHelp).toEqual([
    { ...request, actions, personId: bo.personaId, personName: "Bo", state: "ready" },
  ]);
  expect((await commons(ada.token, "let-go")).outcome).toMatchObject({ status: "committed" });
  expect((await look(bo.token)).wayHelp).toBeUndefined();
  expect((await look(ada.token)).wayHelp).toBeUndefined();
});
