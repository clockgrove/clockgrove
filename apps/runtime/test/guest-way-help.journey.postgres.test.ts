// test-tier: 0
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
  const join = async () => (await world.call("shared_join")).value;
  const ada = await join(),
    bo = await join(),
    cy = await join();
  const look = async (token: string) => (await world.call("shared_look", { token })).value;
  const commons = async (token: string, kind: string, fields = {}) =>
    (await world.call("shared_commons", { token, kind, ...fields })).value;
  const request = { help: "steady", exit: "rope", personId: ada.personaId };
  expect(
    (await commons(ada.token, "steady", { exit: "rope", personId: bo.personaId })).outcome,
  ).toMatchObject({ status: "committed" });
  expect((await look(bo.token)).wayHelp).toEqual([{ ...request, state: "asked" }]);
  expect((await look(cy.token)).wayHelp).toBeUndefined();
  expect((await commons(bo.token, "accept", request)).outcome).toMatchObject({
    status: "committed",
  });
  expect((await look(bo.token)).wayHelp).toEqual([{ ...request, state: "helping" }]);
  expect((await look(cy.token)).wayHelp).toBeUndefined();
  expect(
    (await world.call("shared_go", { token: ada.token, exit: "rope" })).value.outcome,
  ).toMatchObject({ status: "committed", placeId: "beacon.gallery" });
  expect((await look(bo.token)).wayHelp).toEqual([{ ...request, state: "helping" }]);
  await commons(bo.token, "let-go");
  expect((await look(bo.token)).wayHelp).toBeUndefined();
  expect((await look(ada.token)).wayHelp).toBeUndefined();
});
