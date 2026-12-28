// test-tier: 1
// test-seconds: 38
// test-claim: Real multiplayer wins survive a trade, vote, paid hint, undo and change of place.
// test-reason: Four private games run through guest MCP on a Worker with PostgreSQL.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { adminSql } from "./admin-sql.js";
import { guestWorlds } from "./guest-shared-world.js";

const { saveGolden, play } = await import(
  new URL("../../../packages/world-toolchain/src/golden.mjs", import.meta.url).href
);

it("saves and replays a market win and a travelling friend's win", async ({ onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), "living-wins-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const start = await guestWorlds(onTestFinished);
  const pointer = "Take a closer look.";
  const { call, client, fixture } = await start("wins", true, undefined, {
    time: "play",
    steadyWeather: true,
    behavior: {
      trading: { schemaVersion: 1 },
      places: [
        { placeId: "beacon.below", spaces: ["beacon.gallery", "beacon.hall", "beacon.store"] },
        { placeId: "beacon.above", spaces: ["beacon.tower"] },
      ],
    },
    refereeScript: { [pointer]: { kind: "act", act: {}, answers: { first: "no" } } },
    policy: ({ spaces }) => ({
      spaces: spaces.map((s) => ({
        ...s,
        exits: s.id === "beacon.store" ? [] : s.exits.filter((e) => e.to !== "beacon.store"),
      })),
      commons: {
        builderRoles: ["world-member"],
        residentRoles: ["world-member"],
        lots: ["beacon.store"],
        claimable: [],
        materials: [],
        recipes: [],
        quorum: 2,
        settings: [
          {
            id: "hours",
            name: "Hours",
            spaceId: "beacon.gallery",
            initial: "day",
            dayLengthMs: 86400000,
            closedReason: "Closed.",
            options: ["day", "night"].map((id) => ({
              id,
              label: id,
              opensAtMs: 0,
              closesAtMs: 86400000,
            })),
          },
        ],
      },
      games: ["market", "travel"].map((id) => ({
        id,
        name: id,
        about: "Meet in the hall.",
        players: { min: 1, max: 2 },
        start: { on: "players" },
        endings: [
          {
            id: "home",
            name: "Home",
            how: "Find the way.",
            says: "You did it.",
            when:
              id === "market"
                ? { is: "player-in", space: "beacon.gallery" }
                : { is: "player-holds", thing: "beacon.hammer" },
            result: "win",
          },
        ],
        score: {
          name: "Sights",
          points: [{ id: "here", worth: 2, when: { is: "player-in", space: "beacon.hall" } }],
        },
        hints: [{ nudge: "Try again later.", pointer, answer: "Look down." }],
        hintCosts: { pointer: 1 },
      })),
    }),
  });
  // The two private worlds share only the local server. Keep each transcript in call order.
  async function win(game: "market" | "travel") {
    const calls: { name: string; input: object; answer: unknown }[] = [];
    const tokens = new Map<number, string>();
    async function run(player: number, name: string, args: object = {}) {
      const input = { token: tokens.get(player), ...args };
      const { value, error } = await call(name, input);
      expect(error, name + " " + value?.error + " " + value?.reason).toBe(false);
      if (value.token) tokens.set(player, value.token);
      calls.push({ name, input, answer: value });
      return value;
    }
    async function act(player: number, kind: string, fields: object = {}) {
      const result = await run(player, "play_act", { action: { kind, ...fields } });
      expect(result.outcome.status, kind + " " + result.outcome.code).toBe("committed");
      return result;
    }
    const host = await run(1, "play_start", { entry: "invited", time: "play" });
    await act(1, "game-start", { game });
    const [{ id: gameId }] = (await run(1, "play_games")).playing;
    const friend = await run(2, "play_join", { invitation: host.invitation });
    if (game === "travel") {
      expect((await run(2, "play_leave")).outcome.status).toBe("committed");
      expect((await run(2, "play_join")).personaId).toBe(friend.personaId);
    }
    const hall = (await run(1, "play_look")).look;
    expect(hall.people.some((p: { id: string }) => p.id === friend.personaId)).toBe(true);
    await act(1, "game-invite", { gameId, personaId: friend.personaId });
    const [invite] = (await run(2, "play_games")).invitations;
    await act(2, "game-join", { gameId: invite.id });
    const pickup = (player: number, thingId: string) =>
      act(player, "carry", { act: "pickup", thingId });
    if (game === "market") {
      await act(1, "say", { text: "Private greeting." });
      await act(2, "say", { text: "Private answer." });
      expect((await run(1, "play_undo")).outcome.code).toBe("agreement-needed");
      const { undoId } = (await run(2, "play_look")).look.undo;
      expect((await run(2, "play_undo", { undoId, answer: "agree" })).outcome.undone.acts).toBe(2);
      await pickup(1, "beacon.hammer");
      await pickup(2, "beacon.axe-01");
      await act(1, "trade-offer", {
        to: friend.personaId,
        give: "beacon.hammer",
        want: "beacon.axe-01",
      });
      const [offer] = (await run(2, "play_look", { plot: {} })).plot.offers;
      await act(2, "trade-accept", { tradeId: offer.id });
      await act(1, "propose", { settingId: "hours", optionId: "night" });
      const [proposal] = (await run(2, "play_look")).look.proposals;
      await act(2, "vote", { proposalId: proposal.id, choice: "yes" });
      const { hint } = await run(1, "play_hint", { gameId, level: "pointer" });
      expect(hint.cost).toBe(1);
      await act(1, hint.action.kind, hint.action);
      await act(1, "go", { exit: "north" });
    } else {
      await act(2, "go", { exit: "north" });
      const before = tokens.get(2);
      await act(2, "go", { exit: "up" });
      expect(tokens.get(2) !== before).toBe(true);
      await expect
        .poll(async () => (await call("play_look", { token: tokens.get(2) })).value.look?.place?.id)
        .toBe("beacon.tower");
      await act(2, "say", { text: "Private arrival." });
      expect((await run(2, "play_leave", { stepOut: true })).outcome.status).toBe("committed");
      await pickup(1, "beacon.hammer");
    }
    const score = game === "market" ? 1 : 2;
    const won = { result: "win", you: true, score };
    expect(calls.at(-1)?.answer).toMatchObject({
      outcome: {
        endings: [{ gameId, game, ending: "home", says: "You did it.", result: "win", score }],
      },
    });
    expect((await run(1, "play_games")).ended[0].players).toContainEqual(
      expect.objectContaining(won),
    );
    const record = join(directory, game + ".json");
    await writeFile(record, JSON.stringify({ calls, won: true, model: "private-model", cost: 42 }));
    expect(await saveGolden(["--pack", directory, "--record", record])).toBe(0);
    const saved = await readFile(join(directory, "playtest-goldens", game + ".json"), "utf8");
    expect(saved).not.toMatch(/Private |visitor-offer-|proposal-|game-1|token|model|cost| for 1/u);
    const { steps } = JSON.parse(saved);
    expect(steps).toHaveLength(
      calls.filter((c) => ["play_undo", "play_leave", "play_act"].includes(c.name)).length +
        (game === "travel" ? 1 : 0),
    );
    if (game === "travel")
      expect(steps[2]).toMatchObject({ player: 2, seated: 2, action: { kind: "play_join" } });
    expect(steps.at(-1).state.score).toBe(score);
    const result = await play(client, steps);
    expect(result.failure).toBeUndefined();
    expect(result.ending.players).toContainEqual(expect.objectContaining(won));
    if (game === "travel") {
      const back = await run(2, "play_join");
      expect(back.look.place.id).toBe("beacon.tower");
      const notice = expect.objectContaining({
        category: "game",
        private: true,
        text: `${gameId} ended. You did it. You neither won nor lost.`,
      });
      const delivery = await adminSql(
        fixture!.environment,
        `
        SELECT json_agg(json_build_object('seat', m.membership_id = seat->>'worldMembershipId',
          'samePerson', m.persona_id = seat->>'personaId',
          'hasCursor', c.guest_game_positions <> '{}',
          'delivered', (c.guest_game_positions->>e.partition_id)::bigint >= e.partition_sequence,
          'remote', c.guest_partition_id <> e.partition_id))
        FROM clockgrove.events e
        CROSS JOIN LATERAL jsonb_array_elements(e.payload#>'{fact,players}') seat
        LEFT JOIN clockgrove.member_feed_cursors c ON c.world_id=e.world_id AND c.principal_id=seat->>'principalId'
        LEFT JOIN clockgrove.world_memberships m ON m.world_id=e.world_id AND m.principal_id=seat->>'principalId'
        WHERE e.world_id='${host.world.worldId}' AND e.payload#>>'{fact,action}'='game-ended'`,
      );
      expect(back.items, delivery).toContainEqual(notice);
      expect((await run(2, "play_look")).items).not.toContainEqual(notice);
    }
  }
  const results = await Promise.allSettled([win("market"), win("travel")]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
});
