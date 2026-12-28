// test-tier: 1
// test-seconds: 32
// test-claim: Score explanations identify perceived teammates, account for unseen contributions and name the game carried forward.
// test-reason: Player and resident turns, event visibility and carried scores cross the Worker and journal.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

for (const resident of [false, true])
  for (const away of [false, true])
    it(`explains a ${resident ? "resident" : "player"} pickup ${away ? "out of sight" : "in view"}`, async ({
      onTestFinished,
    }) => {
      const start = await guestWorlds(onTestFinished);
      const thing = "beacon.hammer";
      const game = "crew";
      const { call } = await start("crew", true, undefined, {
        time: "play",
        policy: {
          steppedOutBody: "out",
          games: [
            {
              id: game,
              name: "Crew",
              about: "Find the hammer.",
              start: { on: "players" },
              players: { min: 2, max: 2 },
              sides: [
                { id: "team", name: "Team", capacity: 2, holds: {}, onAbandon: { kind: "hold" } },
              ],
              ...(resident && {
                turns: {
                  acts: ["take"],
                  pieces: [thing],
                  leaveOnExit: false,
                  characters: [{ actorId: "beacon.master", fallback: "take" }],
                  phases: [{ id: "search", rule: "ordered", end: { count: 1 } }],
                },
              }),
              score: {
                name: "Tools",
                shared: true,
                carry: { games: 3 },
                points: [
                  ...(!resident && !away
                    ? [
                        {
                          id: "toll",
                          worth: -1,
                          says: "Private gallery toll.",
                          when: { is: "player-in", space: "beacon.gallery" },
                        },
                      ]
                    : []),
                  {
                    id: "found",
                    worth: 3,
                    says: "You found it.",
                    when: { is: "player-holds", thing },
                  },
                ],
              },
              endings: [
                {
                  id: "won",
                  name: "Won",
                  how: "Take the hammer.",
                  says: "Together!",
                  points: 2,
                  when: { is: "player-holds", thing },
                  result: "win",
                },
              ],
            },
          ],
        },
      });
      const ask = async (tool: string, args: Record<string, unknown>) => {
        const result = await call(tool, args);
        expect(result.error, result.text).toBe(false);
        return result.value;
      };
      const { token, invitation } = await ask("start_world", {
        entry: resident ? "one" : "invited",
      });
      const other = resident ? undefined : await ask("enter_world", { invitation });
      const act = async (by: string, action: object) => {
        const { outcome } = await ask("play_act", { token: by, action });
        expect(outcome).toMatchObject({ status: "committed" });
      };
      const begin = async () => {
        await act(token, { kind: "game-start", game });
        const gameId = (await ask("play_games", { token })).playing[0].id;
        if (other) {
          await act(token, { kind: "game-invite", gameId, personaId: other.personaId });
          await act(other.token, { kind: "game-join", gameId });
        }
        return gameId;
      };
      if (away) await act(token, { kind: "go", exit: "north" });
      // Arriving from upstairs costs the teammate a private point before the visible pickup.
      const mixed = other && !away;
      if (mixed) await act(other.token, { kind: "go", exit: "north" });
      const gameId = await begin();
      if (mixed) await act(other.token, { kind: "go", exit: "south" });
      if (resident) await act(token, { kind: "game-pass", gameId });
      else
        expect(
          (await ask("shared_carry", { token: other.token, act: "pickup", thingId: thing })).outcome
            .status,
        ).toBe("committed");
      const { score } = await ask("play_why", { token, gameId });
      const [ending] = (await ask("play_games", { token })).ended;
      expect(score).toMatchObject({
        yours: 2,
        shared: mixed ? 6 : 7,
        unseenWorth: away ? 5 : mixed ? -1 : 0,
      });
      expect(JSON.stringify(score)).not.toContain("Private gallery toll.");
      const own = { worth: 2, says: "Together!", at: expect.any(String) };
      if (away) {
        expect(score.changes).toEqual([{ ...own, act: "world" }]);
        expect(score.sharedChanges).toEqual([]);
        expect(ending).not.toHaveProperty("actor");
        expect(ending).not.toHaveProperty("source");
      } else {
        const actor = resident
          ? { id: "beacon.master", name: "Keeper" }
          : { id: other.personaId, name: expect.any(String) };
        const cause = {
          actor,
          act: resident ? "take" : "pickup",
          description: expect.stringContaining("takes Hammer"),
        };
        expect(score.changes).toEqual([{ ...own, ...cause }]);
        expect(ending.actor).toEqual(actor);
        expect(score.sharedChanges).toMatchObject([
          { ...cause, worth: 3 },
          { ...cause, worth: 2 },
        ]);
      }
      if (!resident && !away) {
        await ask("shared_carry", { token: other.token, act: "drop", thingId: thing });
        const next = await begin();
        expect((await ask("play_why", { token, gameId: next })).score.table).toMatchObject({
          fromGameId: gameId,
          games: 1,
          scores: [{ score: 2 }, { score: 4 }],
        });
      }
    });
