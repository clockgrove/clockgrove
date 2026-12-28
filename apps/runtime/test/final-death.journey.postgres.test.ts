// test-tier: 1
// test-seconds: 25
// test-claim: A lethal step repeats its private question and only confirmation ends saves and undo.
// test-reason: A served private world must commit the wake and the history boundary together.
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { undoing } from "./private-world-undo-fixture.js";
import { truthOf } from "./world-fixture.js";

it("recalls the fatal choice and ends every saved point only on confirmation", async ({
  onTestFinished,
}) => {
  const { world, fixture, call } = await (await guestWorlds(onTestFinished))(
    "final",
    true,
    undefined,
    {
      time: "play",
      policy: () => ({
        actLengths: { care: 1 },
        carrying: true,
        game: { harm: true },
        playerNeeds: {
          finalDeath: true,
          dangers: [
            {
              spaceId: "beacon.hall",
              warnings: [{ afterMs: 0, text: "Smoke!" }],
              fatalAfterMs: 180000,
            },
          ],
          setback: {
            wakeSpaceId: "beacon.gallery",
            healthCost: 1700,
            drop: "all",
            extinguish: false,
          },
        },
      }),
    },
  );
  const sql = truthOf(fixture as never);
  const { start, act, undo, look: sharedLook } = undoing(world, call, sql);
  const mine = await start();
  const { token, scope } = mine;
  const saves = () =>
    sql(
      `SELECT count(*) FROM clockgrove.undo_points WHERE timeline_id='${scope.timelineId}' AND saved`,
    );
  expect(
    (await call("shared_carry", { token, act: "pickup", thingId: "beacon.hammer" })).value.outcome
      .status,
  ).toBe("committed");
  let reply = (await call("shared_sleep", { token, minutes: 5, key: "nap" })).value;
  while (reply.outcome.status === "pending")
    reply = (await call("shared_retry", { token, retry: reply.outcome.retry })).value;
  const friend = (await call("enter_world", { invitation: mine.invitation })).value;
  for (const who of [mine, friend])
    expect(await act(who, "undo-save")).toMatchObject({ saved: true });
  const step = async (action: object) => (await call("play_act", { token, action })).value.outcome;
  const warning = await step({ kind: "fatal" });
  const question =
    "Smoke! You will die and wake in Chart gallery with 8300 health. You will drop everything you carry in Lighthouse hall. You will leave Hammer there. Everyone’s saved points will be erased. You cannot undo this death. Take the fatal step?";
  expect(warning).toMatchObject({
    code: "confirmation-required",
    reason: question,
    confirm: expect.any(String),
  });
  const look = async (key: string) => (await call("play_look", { token: key })).value.look;
  const choice = (await look(token)).condition.fatalQuestion;
  expect(choice).toEqual({
    question,
    yes: { kind: "fatal", confirm: warning.confirm },
    no: "Leave the step unconfirmed.",
  });
  expect((await look(friend.token)).condition.fatalQuestion).toBeUndefined();
  expect(await saves()).toBe("2");
  expect(await step(choice.yes)).toMatchObject({ status: "committed" });
  expect((await sharedLook(mine)).place.id).toBe("beacon.gallery");
  const hammer = decodeCanonicalNode(
    JSON.parse(
      await sql(
        `SELECT value FROM clockgrove.partition_state_rows WHERE timeline_id='${scope.timelineId}' AND collection='thing' AND row_key='beacon.hammer'`,
      ),
    ),
  );
  expect(hammer).toMatchObject({ spaceId: "beacon.hall" });
  expect(hammer).not.toHaveProperty("heldBy");
  expect((await look(token)).condition).toMatchObject({ health: 8300 });
  expect((await look(token)).condition.fatalQuestion).toBeUndefined();
  expect(await saves()).toBe("0");
  expect(await act(friend, "undo-return")).toMatchObject({ code: "no-saved-point" });
  expect(await undo(mine)).toMatchObject({ code: "nothing-to-undo" });
});
