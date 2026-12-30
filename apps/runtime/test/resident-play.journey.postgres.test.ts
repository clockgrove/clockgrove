// test-tier: 1
// test-seconds: 9.8
// test-claim: Play tools finish a card hand and a fight against a seated resident.
// test-reason: Check the real Worker, installed declarations, guest tools and committed events.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

const cards = ["red", "blue"];
const hammer = "beacon.hammer";
const shield = "beacon.glass";
const actorId = "beacon.master";
for (const name of ["cards", "fight"])
  it(`plays ${name} to an end against the keeper`, async ({ onTestFinished }) => {
    const start = await guestWorlds(onTestFinished);
    const fight = name === "fight";
    const when = fight
      ? {
          is: "all",
          of: [
            { is: "player-holds", thing: hammer },
            { is: "thing-state", thing: shield, state: "broken" },
          ],
        }
      : { is: "any", of: cards.map((piece) => ({ is: "player-laid", piece, pile: "attack" })) };
    const { call, fixture } = await start(name, true, undefined, {
      time: "play",
      policy: {
        steppedOutBody: "out",
        ...(!fight && {
          holdings: [
            {
              id: "deck",
              stream: "weather",
              game: name,
              deal: 1,
              outside: "count",
              pieces: cards.map((id) => ({ id, name: id })),
              piles: [
                { id: "defend", face: "up" },
                { id: "attack", face: "up" },
              ],
            },
          ],
        }),
        games: [
          {
            id: name,
            name,
            about: fight ? "Break the opposing shield." : "Defend or attack.",
            start: { on: "world" },
            players: { min: 1, max: 2 },
            turns: {
              pieces: fight ? [hammer, shield, "beacon.desk"] : cards,
              acts: fight ? ["take", "strike"] : ["lay"],
              leaveOnExit: false,
              characters: [
                {
                  actorId,
                  fallback: fight ? ["take", "strike"] : ["lay"],
                  ...(fight && { model: { alias: "unconfigured", maxCostMicrousd: 1 } }),
                  moves: fight
                    ? [
                        {
                          type: "visitor.use",
                          payload: { toolId: hammer, targetId: shield, use: "strike" },
                        },
                      ]
                    : cards.map((id) => ({
                        type: "visitor.commons",
                        payload: {
                          action: {
                            kind: "lay",
                            holdingId: "deck",
                            pileId: "attack",
                            pieceIds: [id],
                          },
                        },
                      })),
                },
              ],
              phases: [{ id: "duel", rule: "ordered", end: { count: fight ? 2 : 1 } }],
            },
            endings: [
              {
                id: "won",
                name: "Won",
                how: "Attack.",
                says: "Hit.",
                when,
                result: "win",
                others: "loss",
              },
            ],
          },
        ],
      },
    });
    const { token, world } = (await call("start_world", { entry: "one" })).value;
    const games = async () => (await call("shared_games", { token })).value;
    const gameId = (await games()).playing[0].id;
    if (fight) {
      const first = await call("shared_use", {
        token,
        toolId: hammer,
        targetId: "beacon.desk",
        use: "strike",
      });
      expect(first.value.outcome.status).toBe("committed");
      expect((await games()).playing[0].turn).toMatchObject({ acts: 1, player: { you: true } });
    }
    // Each private world is dealt its own hand: the Keeper holds the card the player doesn't.
    const mine = fight
      ? undefined
      : (await call("shared_look", { token })).value.holding.pieces[0].id;
    const {
      value: { outcome, perceived, items },
    } = fight
      ? await call("shared_commons", { token, gameId, kind: "game-pass" })
      : await call("shared_commons", {
          token,
          gameId,
          kind: "lay",
          holdingId: "deck",
          pileId: "defend",
          pieceIds: [mine],
        });
    expect(outcome).toMatchObject({ status: "committed" });
    expect(perceived).toEqual(
      fight
        ? ["Keeper takes Hammer.", "Keeper strikes Glass with Hammer. It breaks."]
        : [`Keeper laid the ${cards.find((card) => card !== mine)}.`],
    );
    // A player's own ending is their private notice, with their result.
    expect(items.at(-1)).toMatchObject({
      category: "game",
      private: true,
      text: "Hit. You lost.",
    });
    const sql = truthOf(fixture as never);
    expect((await games()).ended[0]).toMatchObject({
      ending: "won",
      players: [
        { you: true, result: "loss" },
        { id: actorId, name: "Keeper", result: "win" },
      ],
    });
    expect(
      await sql(
        `SELECT count(*) FROM clockgrove.events WHERE world_id='${world.worldId}' AND attribution->>'personaId'='beacon.master' AND ${fight ? "payload->>'use'='strike'" : "payload#>>'{fact,action}'='play'"}`,
      ),
    ).toBe("1");
  });
