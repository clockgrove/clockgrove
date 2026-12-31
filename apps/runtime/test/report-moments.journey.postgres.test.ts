// test-tier: 1
// test-seconds: 30
// test-claim: The reported words come from a witnessed naming, deed or writing, even with screening enabled.
// test-reason: Two small visitor packs exercise distinct perception rules against the real journal.
import { decodeOpaqueId, decodePrivacyCeiling, PRIVACY_CATEGORIES } from "@clockgrove/contracts";
import { PostgreSqlVisitorModeration } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { testPlayerCaller } from "./trusted-context.js";
import { truthOf } from "./world-fixture.js";

it("reports a named room in a haunted inn and a written photograph at a school fair", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const inn = start("inn", true, undefined, {
    policy: ({ spaces }) => ({
      opening: "At this haunted inn, guests build rooms for ghosts.",
      spaces: spaces.map((space) => ({
        ...space,
        exits:
          space.id === "beacon.store"
            ? []
            : space.exits.filter((exit) => exit.to !== "beacon.store"),
      })),
      commons: {
        builderRoles: ["world-guest"],
        residentRoles: ["world-guest"],
        claimable: ["beacon.hall"],
        lots: ["beacon.store"],
        materials: [],
        recipes: [],
        settings: [],
        quorum: 2,
      },
    }),
  });
  const fair = start("fair", true, undefined, {
    policy: {
      opening: "At the school fair, write a message on a photograph.",
      bringing: {
        level: "words",
        photograph: { becomes: "a print", needsLight: false, perVisitor: 3, worldTotal: 9 },
      },
    },
  });
  for (const pack of [inn, fair]) {
    const { fixture, world, call } = await pack;
    const sql = truthOf(fixture as never);
    const { tenantId, worldId } = world.scope;
    await sql(
      `INSERT INTO clockgrove.visitor_moderation_settings VALUES ('${tenantId}','${worldId}','{chalk}')`,
    );
    const { token, personaId } = (await call("play_join")).value;
    const other = (await call("play_join")).value.token;
    const act = async (kind: string, args: object = {}) => {
      const { value, text } = await call(kind, { token, ...args });
      expect(value.outcome?.status, text).toBe("committed");
      return value.outcome;
    };
    if (pack === inn) {
      await act("claim");
      await act("build", {
        name: "Ghost loft",
        description: "An empty attic.",
        exit: "stairs",
        returnExit: "down",
      });
    } else {
      const item = "0b1f3c52-6a4e-4f0e-9d0a-5f4c1f6f2a11";
      await sql(`INSERT INTO clockgrove.media_items(tenant_id,world_id,principal_id,item_id,kind,state,words)
     SELECT tenant_id,world_id,principal_id,'${item}','photo','words','A prize ribbon.' FROM clockgrove.world_memberships
     WHERE persona_id='${personaId}' LIMIT 1`);
      const target = (await act("bring", { item })).thingId;
      await act("write", { target, text: "Blue chalk." });
      await act("play", { target });
    }
    const { items } = (await call("wait", { token: other })).value;
    const moments = items.filter((m: { personId: string }) => m.personId === personaId);
    expect(moments).toHaveLength(2);
    for (const m of moments) {
      const answer = await call("play_report", {
        token: other,
        personId: personaId,
        eventId: m.eventIds[0],
        requestId: m.eventIds[0].slice(-20),
      });
      expect(answer.value, answer.text).toMatchObject({ received: true });
    }
    const review = new PostgreSqlVisitorModeration(fixture!.runtime);
    const owner = {
      tenantId: decodeOpaqueId(tenantId, "TenantId"),
      principalId: decodeOpaqueId(world.owner.principalId, "PrincipalId"),
      privacyCeiling: decodePrivacyCeiling({
        version: 1,
        allowedCategories: [...PRIVACY_CATEGORIES],
      }),
      ...testPlayerCaller,
    };
    const reports = await review.reports(owner, worldId);
    expect(reports).toHaveLength(2);
    expect(reports[1]?.text).toContain(pack === inn ? "Ghost loft" : "Blue chalk.");
    if (pack === fair) {
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.visitor_reviews WHERE evidence::text LIKE '%Blue chalk.%'",
        ),
      ).toBe("0");
      expect((await review.queue(owner, worldId)).map((row) => row.flagged)).toEqual([
        true,
        false,
        false,
      ]);
      await review.act(owner, worldId, reports[1]!.id, "mute");
      expect((await call("say", { token, text: "No more." })).value.outcome.status).toBe("refused");
      await review.undo(owner, worldId, reports[1]!.id);
      expect((await act("say", { text: "Welcome back." })).status).toBe("committed");
    }
  }
});
