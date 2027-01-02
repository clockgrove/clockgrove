// test-tier: 1
// test-seconds: 31
// test-claim: Guest acts carry signed confirmations and corrections through the same dispatch, including new acts.
// test-reason: The native judge boundary signs real tickets and PostgreSQL records each accepted command.
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it, vi } from "vitest";
import { GUEST_TALK_ROUTE } from "../src/guest-shared.js";
import { SharedRefusal } from "../src/guest-tools/accepted.js";
import type { GuestToolContext } from "../src/guest-tools/index.js";
import "../src/guest-tools/index.js";
import { definePlayedAct, playedActs, sharedRun } from "../src/guest-tools/played-acts.js";
import { text } from "../src/guest-tools/schema.js";
import { sharedPlay } from "../src/guest-tools/shared-play.js";
import type { Body } from "./lighthouse-world.js";
import { playOverHttp } from "./play-over-http.js";
import { PERSON, privatePersona, startPrivateWorld } from "./private-world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("clears held words once for speech, errands, shared tools and a new act", async ({
  onTestFinished,
}) => {
  vi.stubEnv("MODERATION_SHADOW_CONFIG", JSON.stringify({ modelAlias: "judge", model: "j/j" }));
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  await runNativeWorldOwnerJourney(
    "fixture+orders",
    async (town) => {
      const { scope, act } = await startPrivateWorld(town, true);
      await act("visitor.join", { name: "Ada" }, PERSON);
      await act("visitor.join", { name: "Bo" });
      const submitted: number[] = [];
      let commandBytes = "";
      const shared = sharedPlay(
        {
          retrySecret: crypto.randomUUID(),
          member: {
            credential: await town.token(PERSON),
            subject: "principal-outsider",
            destination: async () => ({ ...scope }),
          },
          runtime: async (request) => {
            const command = new URL(request.url).pathname === "/v1/runtime/commands";
            if (command) commandBytes = await request.clone().text();
            const response = await playOverHttp(request, (sent) => town.fetch(sent));
            if (command) submitted.push(response.status);
            return response;
          },
        },
        await town.origin(),
        0,
      );
      // A new act with its own field name and no knowledge of personal details.
      definePlayedAct("announce", {
        properties: { notice: text, via: text },
        optional: ["via"],
        async run(play, { token, notice, via }) {
          const sender = String(token);
          if (via === "command")
            return { outcome: await play.command(sender, { ...scope }, "say", { text: notice }) };
          // Replay the exact bytes the runtime held on the first attempt.
          if (via === "submit") return { outcome: await play.submit(sender, commandBytes) };
          if (via === "required")
            return {
              outcome: await play.required("runtime", GUEST_TALK_ROUTE, sender, {
                version: 1,
                ...scope,
                actorId: "beacon.master",
                messageId: crypto.randomUUID(),
                text: notice,
              }),
            };
          return play.act(sender, "say", { text: notice });
        },
      });
      onTestFinished(() => {
        if (playedActs instanceof Map) playedActs.delete("announce");
      });
      const phone = "Call me on 202-555-0100.";
      const play = async (tool: string, fields: object, ticket?: unknown) => {
        const { outcome } = await sharedRun(tool)(shared, { token: "world", ...fields, ticket }, {
          shared,
        } as GuestToolContext);
        return outcome as Record<string, unknown>;
      };
      const clear = async (tool: string, fields: object, choice: "confirmation" | "correction") => {
        submitted.length = 0;
        const held = await play(tool, fields);
        expect(held).toMatchObject({
          status: "refused",
          code: "personal-details",
          outcome: "confirm",
          kinds: ["phone_number"],
          confirmation: expect.any(String),
          correction: expect.any(String),
        });
        expect(await play(tool, fields, held[choice])).toMatchObject({ status: "committed" });
        expect(submitted).toEqual([422, 200]);
      };
      const look = await shared.lookAt("world", { ...scope });
      expect(look.people).toContainEqual(expect.objectContaining({ name: "Bo" }));
      const personId = look.people.find((person) => person.name === "Bo")!.id;
      await clear(
        "play_act",
        { action: { kind: "whisper", personId, text: phone } },
        "confirmation",
      );
      // A resident's reply can remain pending. Count the player's own line in the journal.
      const talk = { action: { kind: "talk", personId: "beacon.master", text: phone } };
      const lines = () =>
        town.sql(
          `SELECT count(*) FROM clockgrove.events WHERE world_id='${scope.worldId}' AND event_type='VisitorSpeech' AND payload->>'kind'='say' AND payload->>'text'='${phone}'`,
        );
      const held = await play("play_act", talk);
      expect(held).toMatchObject({ code: "personal-details", correction: expect.any(String) });
      expect(await lines()).toBe("0");
      await play("play_act", talk, held.correction);
      expect(await lines()).toBe("1");
      const errand = {
        act: "send",
        place: "beacon.gallery",
        task: "tell",
        thing: await privatePersona(town, scope.worldId, PERSON),
        words: phone,
      };
      await clear(
        "play_act",
        { action: { kind: "order", characterId: "beacon.master", ...errand } },
        "correction",
      );
      await clear(
        "play_act",
        { action: { kind: "order", characterId: "beacon.pilot", ...errand } },
        "confirmation",
      );
      const orders =
        await town.sql(`SELECT json_agg(payload->'kernelEvent' ORDER BY partition_sequence)
          FROM clockgrove.events WHERE world_id='${scope.worldId}' AND event_type='order.given'`);
      const recorded: unknown[] = JSON.parse(orders || "[]");
      expect(recorded.map((event) => decodeCanonicalNode(event))).toMatchObject(
        ["beacon.master", "beacon.pilot"].map((objectId) => ({
          payload: { objectId, order: { task: { kind: "tell", text: phone } } },
        })),
      );
      for (const kind of ["say", "emote"]) {
        await clear("play_act", { action: { kind, text: phone } }, "confirmation");
        await clear("play_act", { action: { kind, text: phone } }, "correction");
      }
      await clear("play_act", { action: { kind: "announce", notice: phone } }, "correction");
      const announcement = { kind: "announce", notice: phone };
      const withheld = await play("play_act", talk);
      expect(withheld).toMatchObject({
        code: "personal-details",
        confirmation: expect.any(String),
      });
      try {
        await play(
          "play_act",
          { action: { ...announcement, via: "required" } },
          withheld.confirmation,
        );
      } catch (error) {
        // As with talk above, the resident can fail to answer after the player spoke.
        if (!(error instanceof SharedRefusal)) throw error;
        expect(error.body.status).toBeGreaterThanOrEqual(500);
      }
      expect(await lines()).toBe("5");
      for (const via of ["command", "submit"]) {
        submitted.length = 0;
        const held = await play("play_act", { action: announcement });
        expect(held).toMatchObject({ code: "personal-details", confirmation: expect.any(String) });
        expect(
          await play("play_act", { action: { ...announcement, via } }, held.confirmation),
          via,
        ).toMatchObject({ status: "committed" });
        expect(submitted, via).toEqual([422, 200]);
      }
      for (const [kind, act] of playedActs)
        expect(act.properties, kind).not.toHaveProperty("ticket");
      const say = (text: string) => play("play_act", { action: { kind: "say", text } });
      expect(await say(phone)).toMatchObject({ code: "personal-details" });
      expect(await say("Call me tomorrow.")).toMatchObject({ status: "committed" });
      expect(
        await town.sql(
          `SELECT payload->>'kind', count(*) FROM clockgrove.events WHERE world_id='${scope.worldId}' AND event_type='VisitorSpeech' AND payload->>'text'='${phone}' GROUP BY 1 ORDER BY 1`,
        ),
      ).toBe("emote|2\nsay|7\nwhisper|1");

      // A held name lets its player in once confirmed, in the world already made for them.
      await town.sql("UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=2");
      const origin = await town.origin();
      const enter = async (who: string) => {
        const credential = await town.token(who);
        let place: Record<string, unknown> = { ...town.scope };
        const member = {
          credential,
          subject: who,
          home: async () => ({ ...town.scope }),
          destination: async () => place,
          bind: async (world: Record<string, unknown>) => {
            place = { ...town.scope, ...world };
            return "bound";
          },
        };
        const games = async () => Response.json({ narrator: null });
        const runtime = (request: Request) => playOverHttp(request, (sent) => town.fetch(sent));
        const shared = sharedPlay({ retrySecret: "retry", member, games, runtime }, origin, 0);
        const context = { shared, member } as unknown as GuestToolContext;
        return async (tool: string, args: object): Promise<Body> =>
          sharedRun(tool)(shared, { token: "world", ...args }, context).catch(
            (refusal: SharedRefusal) => refusal.body,
          );
      };
      const starter = await enter(PERSON);
      const name = "Ada 202-555-0100";
      const made = await starter("play_start", { name });
      expect(made).toMatchObject({
        error: "personal-details",
        kinds: ["phone_number"],
        worldName: expect.any(String),
        validUntil: expect.any(String),
      });
      const { token, invitation } = made;
      const joined = await starter("play_join", { token, name, ticket: made.confirmation });
      expect(joined.look.you.name).toBe(name);
      const friend = await enter("local-reader-session");
      const way = { invitation, name: "Bo 202-555-0100" };
      const { correction } = await friend("play_join", way);
      expect((await friend("play_join", { ...way, ticket: correction })).world).toEqual(made.world);
    },
    {
      referenceModel: true,
      memberPlay: true,
      modelTransport: async (request) => {
        const body = await request.text();
        const { questions } = JSON.parse(body) as {
          questions: Record<string, { type: string; criteria?: object }>;
        };
        return Response.json({
          answers: Object.fromEntries(
            Object.entries(questions).map(([name, { type, criteria }]) => [
              name,
              type === "boolean"
                ? {
                    type,
                    probability: Number(name === "phone_number" && body.includes("555-0100")),
                  }
                : { type, choice: Object.keys(criteria ?? {})[0] },
            ]),
          ),
        });
      },
    },
  );
});
