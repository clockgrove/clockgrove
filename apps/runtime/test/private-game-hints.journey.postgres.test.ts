import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PrivateGameClient } from "../../../packages/client/src/index.js";
import { writeLighthouseGame } from "../../../packages/simulator/test/fixtures/winnability.js";
import { call, serve } from "./private-game-http.js";

const win = { kind: "moved", spaceId: "beacon.tower" };

it("charges only the player for visible steps of the lighthouse win without taking turns", async ({
  onTestFinished,
}) => {
  const pack = await mkdtemp(join(tmpdir(), "private-hints-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  await writeLighthouseGame(pack, { win, hints: { policy: "walkthrough", cost: 1 } }, "forward");
  await serve(pack, async ({ origin, owner }) => {
    const { answer, token } = await call(origin, "", undefined, {});
    const path = `/${answer.gameId}`;
    const play = (suffix: string, body?: object) => call(origin, path + suffix, token, body);
    expect(await call(origin, path + "/hint", owner.credential, {}, 404)).toEqual({
      error: "unknown-game",
    });
    const client = new PrivateGameClient(origin);
    const ask = () => client.hint(answer.gameId, token);
    const request = { kind: "hint-request" };
    const nudge = { level: "nudge", text: "Consider another direction.", cost: 1 };
    const pointer = { level: "pointer", text: "Try one of the visible exits.", cost: 1 };
    for (const exit of ["north", "up"]) {
      const solution = { level: "answer", text: `Go ${exit}.`, cost: 1 };
      for (const hint of [nudge, pointer, solution]) expect(await ask()).toEqual({ hint });
      if (exit === "north") {
        expect(await play("")).toMatchObject({ turn: 0, score: -3 });
        expect(await play("/why-score")).toEqual({
          points: [2, 4, 6].map((cause) => ({ cause, cost: 1, event: { kind: "hint" } })),
        });
        expect(await play("/why?event=3")).toEqual({
          event: { kind: "hint", cause: 2, ...nudge },
          cause: request,
        });
        const copy = await call(origin, path + "/copy", owner.credential, { position: 2 });
        expect(copy.answer).toMatchObject({ turn: 0, score: -1 });
        expect(await client.hint(copy.answer.gameId, copy.token)).toEqual({
          hint: pointer,
        });
      }
      await play("/act", { kind: "move", exit });
    }
    expect(await play("")).toMatchObject({ turn: 2, score: -6, outcome: "won" });
    expect(await ask()).toEqual({
      refusal: { code: "no-hint", reason: "No further hint is available." },
    });
    expect(await play("/undo", {})).toMatchObject({ turn: 1, score: -6 });
    expect(await play("/start-over", {})).toMatchObject({ turn: 0, score: 0 });
    expect(await play("/why-score")).toEqual({ points: [] });
  });
}, 240_000);

it("refuses disabled hints in the pack's words without changing score or history", async ({
  onTestFinished,
}) => {
  const pack = await mkdtemp(join(tmpdir(), "private-off-"));
  onTestFinished(() => rm(pack, { recursive: true, force: true }));
  const reason = "No clues today.";
  await writeLighthouseGame(pack, { win, hints: { policy: "off", offReason: reason } }, "forward");
  await serve(pack, async ({ origin }) => {
    const { answer, token } = await call(origin, "", undefined, {});
    const path = `/${answer.gameId}`;
    const before = await call(origin, path + "/journal", token);
    expect(await new PrivateGameClient(origin).hint(answer.gameId, token)).toEqual({
      refusal: { code: "hints-off", reason },
    });
    expect(await call(origin, path, token)).toEqual(answer);
    expect(await call(origin, path + "/journal", token)).toEqual(before);
  });
}, 240_000);
