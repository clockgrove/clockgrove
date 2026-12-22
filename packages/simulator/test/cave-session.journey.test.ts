import { expect, it } from "vitest";
import { loadExpedition } from "./fixtures/expedition.js";

const { expedition } = await loadExpedition();

it("restores the saved branch and its earlier undo targets after confirming replacement", () => {
  const game = expedition.start();
  game.act("save");
  game.act("take lantern");
  game.act("go mouth");
  const checkpoint = game.view().state;
  expect(game.act("save")?.prompt?.warning).toBe(
    "Replace your only save? The old save will be lost.",
  );
  expect(game.act("cancel")?.saved).toBe(0);
  game.act("save");
  expect(game.act("confirm")?.saved).toBe(3);
  game.act("undo");
  game.act("light");
  expect(game.act("restore")?.prompt?.warning).toBe(
    "Restore your save? Unsaved progress will be lost.",
  );
  expect(game.act("cancel")?.state.oil).toBe(5);
  game.act("restore");
  expect(game.act("confirm")?.state).toEqual(checkpoint);
  expect(game.act("undo")?.state).toEqual({
    place: "cave.hut",
    lamp: "carried",
    treasure: "cave.gallery",
    oil: 6,
    lit: false,
    exposure: 0,
    seepPhase: 1,
    basin: 0,
    won: false,
  });
});

it("requires a separate fatal confirmation and replays death, save and restore exactly", () => {
  const game = expedition.start();
  for (const action of [
    "take lantern",
    "go mouth",
    "go seep",
    "go stairs",
    "go ledge",
    "light",
    "go gallery",
    "take stone",
    "save",
  ] as const) {
    expect(game.act(action)).toBeDefined();
  }
  const before = game.view();
  expect(game.act("wait")).toMatchObject({
    events: [],
    state: before.state,
    prompt: {
      command: "wait",
      warning:
        "You will die, drop everything on the ledge and lose your save and undo history. Continue?",
    },
  });
  expect(game.view().commands).toEqual(["confirm", "cancel"]);
  expect(game.act("wait")).toBeUndefined();
  game.act("cancel");
  expect(game.view()).toEqual(before);
  game.act("wait");
  const resumed = expedition.resume(game.journal());
  expect(resumed.view()).toEqual(game.view());
  const death = resumed.act("confirm");
  expect(death).toEqual({
    gameId: "game-1",
    guestId: "guest-1",
    command: "confirm",
    position: 13,
    saved: null,
    prompt: null,
    events: [{ kind: "turn", action: "wait" }, { kind: "low", left: 2 }, { kind: "death" }],
    state: {
      place: "cave.hut",
      lamp: "cave.ledge",
      treasure: "cave.ledge",
      lit: false,
      oil: 2,
      basin: 4,
      seepPhase: 1,
      exposure: 0,
      won: false,
    },
  });
  expect(resumed.act("undo")).toBeUndefined();
  expect(resumed.act("restore")).toBeUndefined();
  resumed.act("go mouth");
  resumed.act("save");
  resumed.act("go seep");
  resumed.act("restore");
  expect(resumed.act("confirm")?.position).toBe(14);
  const journal = resumed.journal();
  const replayed = expedition.resume(journal);
  expect(replayed.journal()).toEqual(journal);
  expect(replayed.view()).toEqual(resumed.view());
  expect(replayed.act("undo")?.state).toEqual(death?.state);
  expect(replayed.act("undo")).toBeUndefined();
  expect(() =>
    expedition.resume(
      journal.map((record) => (record.position === 13 ? { ...record, events: [] } : record)),
    ),
  ).toThrow("Inconsistent expedition journal");
});
