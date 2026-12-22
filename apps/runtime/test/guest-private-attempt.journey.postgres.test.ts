import { expect, it } from "vitest";
import {
  disclosure,
  gold,
  guestWorlds,
  mark,
  narrator,
  pair,
  scratch,
} from "./guest-shared-world.js";

it("has the referee rule a guest's private attempt, leaving a mark, no effect or a refusal", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("open", true);
  const started = (await call("start_game")).value;
  expect(started.narrator).toEqual(narrator);
  const attempt = (text: string, hints: Record<string, string> = {}) =>
    call("act", {
      gameId: started.gameId,
      token: started.token,
      action: { kind: "attempt", text, ...hints },
    });
  expect(await attempt(scratch, { targetId: "Desk" })).toMatchObject({
    error: true,
    value: { error: "unknown-id" },
  });
  expect((await attempt(scratch, { toolId: pair.targetId })).value.refusal).toEqual({
    code: "no-effect",
    reason: "That action has no supported effect here.",
  });
  const unchanged = await attempt(gold, pair);
  expect(unchanged.structured).toMatchObject({
    turn: 1,
    look: started.answer.look,
    ruling: { changed: false, reason: "That action has no supported effect here.", disclosure },
  });
  const marked = await attempt(scratch);
  expect(marked.structured).toMatchObject({ turn: 2, ruling: { ...mark, ...pair } });
  expect(marked.value.look.entities).toContainEqual({
    id: pair.targetId,
    name: "Desk",
    description: "A chart desk bolted to the floor. It bears a light mark.",
  });
  expect((await attempt("Try again.")).value.refusal).toEqual({
    code: "referee-budget",
    reason: "That can't be tried right now. Try one of the actions look lists.",
  });
  expect((await attempt("Make it disappear.")).value.refusal).toEqual({
    code: "referee-unavailable",
    reason:
      "That couldn't be worked out just now. Try again, or try one of the actions look lists.",
  });
});
