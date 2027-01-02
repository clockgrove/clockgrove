// test-tier: 1
// test-seconds: 38
// test-claim: A guest's undo agreed elsewhere keeps the character's refusal and is unavailable during passage.
// test-reason: Needs two live place owners, their PostgreSQL journal and a restarted MCP server.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NO_METRICS } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { readPlaceMessages } from "../src/place-messages.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { guestScope } from "./guest-shared-world.js";
import { packWith, undoing } from "./private-world-undo-fixture.js";
import { type Call, serving } from "./wickerfold-world.js";
import { truthOf, withClient } from "./world-fixture.js";

const pilot = "beacon.pilot";
const upper = "beacon.upper";
const talk = async (call: Call, token: string, text: string) => {
  const { outcome } = (
    await call("play_act", { token, action: { kind: "talk", personId: pilot, text } })
  ).value;
  expect(outcome, JSON.stringify(outcome)).toMatchObject({
    status: "committed",
    reply: { speaker: { id: pilot } },
  });
  return outcome.reply.text;
};

it("keeps refusals across places at rest and on either side of a crossing", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "undo-places-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const worker = bundleLocalWorker(directory);
  const source = path.resolve(import.meta.dirname, "../../../worlds/fixture");
  const spaces: string[] = [];
  const pack = await packWith(
    source,
    directory,
    {
      clock: (policy) => {
        policy.time = "play";
      },
      visitors: (policy) => {
        policy.sharedGuests = true;
        for (const room of policy.spaces) if (room.id !== upper) spaces.push(room.id);
      },
      behavior: ({ policy }) => {
        policy.places = [
          { placeId: "town", spaces: spaces.sort() },
          { placeId: "upper", spaces: [upper] },
        ];
        policy.stances = {
          schemaVersion: 1,
          subjects: [
            {
              id: "bell",
              undo: "kept",
              asked: ["the bell"],
              facts: [
                {
                  id: "rang",
                  claims: [
                    { id: "yes", says: "It rang.", heard: ["it rang"], true: true },
                    { id: "no", says: "It was silent.", heard: ["it was silent"] },
                  ],
                },
              ],
            },
          ],
          characters: [
            {
              actorId: pilot,
              believes: ["yes"],
              subjects: [
                {
                  subject: "bell",
                  stance: "tell",
                  tell: { says: "It rang.", claims: ["yes"] },
                  closed: { says: "No more about that.", claims: [] },
                },
              ],
            },
          ],
        };
      },
    },
    {
      archetypes: {
        pilot: (resource) => {
          resource.components["clockgrove.conversation-mode"].state.mode = "interpreted";
        },
      },
    },
  );
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const sql = truthOf(fixture);
    const serve = serving(
      fixture,
      worker,
      pack,
      path.join(directory, "games"),
      undefined,
      {},
      {
        manualReactions: true,
      },
    );
    // The local worker leaves world reactions for the test to deliver through the place owner.
    const deliver = (tenantId: string, dispatch: string) =>
      withClient(fixture.environment, async (client) => {
        const owner = new PostgreSqlCommandOwner(client, NO_METRICS);
        const { messages } = await readPlaceMessages(
          client,
          decodeOpaqueId(tenantId, "TenantId"),
          dispatch + ":dispatch:world-reactions",
        );
        const [arrival] = messages;
        expect(
          await owner.answerPlace(arrival!.scope, arrival!.message, () => BigInt(Date.now())),
        ).toMatchObject({ outcome: "committed" });
      });
    const players = await serve("provision", async (world, call) => {
      const saved = [];
      for (const when of [
        "at home",
        "travelling before undo",
        "travelling at the restored point",
      ]) {
        const restoredInTransit = when === "travelling at the restored point";
        const { command } = undoing(world, call, sql);
        const mine = (await call("play_start", { entry: "invited" })).value;
        const { token } = mine;
        const scope = await guestScope(world.origin, token);
        const departure = `pilot-departs-${scope.worldId}`;
        const operator = { token: world.owner.credential, personaId: "persona-owner" };
        if (when !== "at home") {
          await sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants||'{runtime:world-command,runtime:world-move-object}'))
            WHERE world_id='${scope.worldId}' AND principal_id='${world.owner.principalId}'`);
          await command(scope, operator, "visitor.join");
        }
        const friend = (await call("play_join", { invitation: mine.invitation })).value;
        if (!restoredInTransit) {
          expect(await talk(call, token, "What about the bell?")).toBe("It rang.");
          expect(await talk(call, token, "It was silent.")).toBe("No more about that.");
        }
        const move = {
          token: friend.token,
          key: "go-north",
          action: { kind: "go", exit: "north" },
        };
        const moved = (await call("play_act", move)).value;
        expect(moved.outcome).toMatchObject({ crossing: { spaceId: upper } });
        expect(moved.may?.undo).toBe(false);
        expect.soft(moved.time).toEqual({ moves: "play", running: true });
        const away = { token: moved.token };
        // Until the walk is over the destination asks for the same call again and records nothing.
        expect((await call("play_undo", away)).value.outcome).toMatchObject({
          status: "pending",
          code: "world_catching_up",
        });
        const dispatch = await sql(
          `SELECT command_id FROM clockgrove.events WHERE world_id='${scope.worldId}' AND event_type='place.departed'`,
        );
        await deliver(scope.tenantId!, dispatch);
        const arrived = (await call("play_look", away)).value;
        expect(arrived.may.undo).toBe(true);
        expect(arrived.may.act.length).toBeGreaterThan(0);
        const repeated = (await call("play_act", move)).value;
        expect(repeated.may).toEqual(arrived.may);
        expect(repeated.time).toEqual(arrived.time);
        if (when !== "at home") {
          const revision = await sql(
            `SELECT revision FROM clockgrove.partition_states WHERE world_id='${scope.worldId}' AND space_id='${scope.spaceId}'`,
          );
          await command(
            scope,
            operator,
            "place.depart",
            { objectId: pilot, toSpaceId: upper, reason: "To check the charts." },
            "committed",
            departure,
            { partitionRevision: BigInt(revision) },
          );
        }
        // Take back the bluff, then take back a truthful correction on the same crossing.
        for (const claim of restoredInTransit ? ["It was silent.", "It rang."] : [undefined]) {
          if (claim) {
            const said = await call("play_act", {
              token,
              action: { kind: "say", text: "Is anyone there?" },
            });
            expect(said.value.outcome.status).toBe("committed");
            await deliver(scope.tenantId!, departure);
            expect(await talk(call, moved.token, claim)).toBe(
              claim === "It rang." ? "It rang." : "No more about that.",
            );
          }
          expect((await call("play_look", { token })).value.may.undo).toBe(true);
          const asked = (await call("play_undo", { token })).value.outcome;
          expect(asked.code).toBe("agreement-needed");
          if (when === "travelling before undo")
            await command(
              scope,
              operator,
              "visitor.commons",
              { action: { kind: "undo-agree", undoId: asked.undoId } },
              "agreement-needed",
            );
          const agreed = (
            await call("play_undo", { ...away, undoId: asked.undoId, answer: "agree" })
          ).value.outcome;
          expect(agreed).toMatchObject({
            undone: { kept: ["the subject “the bell” stays closed"] },
          });
          // Only the hall can hold it, or neither place while the pilot is on the way.
          expect(
            await sql(
              `SELECT space_id FROM clockgrove.partition_states WHERE world_id='${scope.worldId}' AND document::text LIKE '%"claimId"%'`,
            ),
          ).toBe(restoredInTransit ? "" : "beacon.hall");
          if (!restoredInTransit)
            expect(await talk(call, token, "What about the bell?")).toBe("No more about that.");
        }
        saved.push({
          scope,
          token: restoredInTransit ? moved.token : friend.token,
          pending: restoredInTransit ? departure : undefined,
        });
      }
      return saved;
    });
    await serve("resume", async (world, call) => {
      const { owner } = undoing(world, call, sql);
      for (const player of players) {
        const rooms = (
          await sql(
            `SELECT space_id FROM clockgrove.partition_states WHERE world_id='${player.scope.worldId}' ORDER BY space_id`,
          )
        ).split("\n");
        expect(rooms).toHaveLength(2);
        const replay = async () => {
          for (const spaceId of rooms) {
            const request = { schemaVersion: 1, ...player.scope, spaceId };
            const { journalHead } = await owner("journal", request);
            const { replay } = await owner("journal", { ...request, replayTo: journalHead });
            expect(replay).toMatchObject({ status: "replayed", matchesLive: true });
          }
        };
        await replay();
        if (player.pending) {
          await deliver(player.scope.tenantId!, player.pending);
          await replay();
        }
        expect(await talk(call, player.token, "What about the bell?")).toBe("No more about that.");
      }
    });
  });
});
