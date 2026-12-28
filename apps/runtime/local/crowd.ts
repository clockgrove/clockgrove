import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JournalRevisionConflictError } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { visitorFixture } from "../test/visitor-fixture.js";
import type { DatabaseFixture } from "../test/world-fixture.js";
import { createCrowdAudit } from "./crowd-audit.js";

const objectId = "beacon.hammer";

type Sample = { kind: "move" | "say" | "mobility"; ms: number; inFlight: number };

function point(visitors: number, samples: Sample[], elapsedMs: number) {
  const timings = samples.map((sample) => sample.ms);
  const p95For = (kind: Sample["kind"]) => {
    const values = samples
      .filter((sample) => sample.kind === kind)
      .map((sample) => sample.ms)
      .sort((a, b) => a - b);
    return values[Math.ceil(values.length * 0.95) - 1]!;
  };
  timings.sort((a, b) => a - b);
  const percentile = (p: number) => timings[Math.ceil(timings.length * p) - 1]!;
  const p95Ms = percentile(0.95);
  return {
    visitors,
    commands: timings.length,
    peakInFlight: Math.max(...samples.map((sample) => sample.inFlight)),
    elapsedMs,
    p50Ms: percentile(0.5),
    p95Ms,
    moveP95Ms: p95For("move"),
    sayP95Ms: p95For("say"),
    maxMs: timings.at(-1),
  };
}

export async function qualifyCrowd(fixture: DatabaseFixture, mode: "smoke" | "qualification") {
  const smoke = mode === "smoke";
  const size = smoke ? 4 : 50;
  const durationMs = smoke ? 0 : 10 * 60_000;
  const world = await visitorFixture(fixture);
  const { identity, sql, submit, target } = world;
  type Actor = typeof identity;
  const actors = [identity];
  for (let i = 1; i < size; ++i) {
    actors.push({
      principalId: decodeOpaqueId(`crowd${i}`, "PrincipalId"),
      worldMembershipId: decodeOpaqueId(`crowd${i}-member`, "WorldMembershipId"),
      personaId: decodeOpaqueId(`crowd${i}-persona`, "WorldPersonaId"),
    });
  }
  await sql(`UPDATE clockgrove.world_memberships SET grants = array_append(grants,'runtime:world-observe') WHERE principal_id='reader';
    INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id)
      SELECT '${target.tenantId}', 'crowd'||i FROM generate_series(1,${size - 1}) AS i;
    INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'crowd'||i,'crowd'||i||'-member','crowd'||i||'-persona',roles,grants,privacy_ceiling,now()
      FROM clockgrove.world_memberships CROSS JOIN generate_series(1,${size - 1}) AS i WHERE principal_id='reader'`);

  const joins = await Promise.all(
    actors.map(async (actor) => {
      const key = `join-${actor.principalId}`;
      const result = await submit(key, undefined, null, actor);
      assert.equal(result.value.status, "committed");
      assert.equal(result.value.visitorSpaceId, "beacon.hall");
      assert.partialDeepStrictEqual(result.events[0], {
        type: "VisitorTransition",
        payload: { spaceId: "beacon.hall" },
      });
      return { key, actor, result };
    }),
  );
  const audit = await createCrowdAudit(fixture, world, actors);
  for (const { key, actor, result } of joins) audit.record(key, actor, result);

  let sequence = 0;
  let revision = 0n;
  let pending = 0;
  const timings: Sample[] = [];
  async function send(
    actor: Actor,
    input: string | object,
    expected: bigint | null = null,
    scheduled = performance.now(),
  ) {
    const key = `crowd-${++sequence}`;
    const kind = typeof input === "string" ? "move" : "text" in input ? "say" : "mobility";
    const releases = typeof input === "object" && "kind" in input && input.kind === "own-release";
    const inFlight = ++pending;
    const result = await submit(
      key,
      releases ? { action: input } : input,
      expected,
      actor,
      kind === "say" ? "visitor.say" : releases ? "visitor.commons" : undefined,
    ).finally(() => {
      --pending;
      timings.push({ kind, ms: performance.now() - scheduled, inFlight });
    });
    assert.equal(result.value.status, "committed", key);
    audit.record(key, actor, result);
    const event = result.events[0];
    const { giftId } = result.value as { giftId?: string };
    if (typeof input === "string") {
      const spaceId = input === "north" ? "beacon.gallery" : "beacon.hall";
      assert.equal(result.value.visitorSpaceId, spaceId);
      assert.partialDeepStrictEqual(
        event,
        { type: "VisitorTransition", payload: { spaceId } },
        key,
      );
    } else if ("text" in input) {
      assert.partialDeepStrictEqual(event, { type: "VisitorSpeech", payload: input }, key);
    } else if ("kind" in input && input.kind === "give") {
      // An offer only: the giver holds the thing until the other visitor accepts.
      assert.partialDeepStrictEqual(event, {
        type: "visitor.commons",
        payload: { fact: { action: "offer", gift: { id: giftId, objectId } } },
      });
      assert.deepEqual(result.value.inventory, [objectId]);
      assert.equal(BigInt(result.value.revision), expected! + 1n);
    } else if ("kind" in input && input.kind === "own-release") {
      assert.partialDeepStrictEqual(event, {
        type: "visitor.commons",
        payload: { fact: { action: "own-pass", objectId, owner: null } },
      });
    } else if ("kind" in input) {
      assert.partialDeepStrictEqual(
        event,
        {
          type: "visitor.mobility",
          payload:
            input.kind === "accept-gift" ? { kind: "give" } : { kind: input.kind, action: input },
        },
        key,
      );
      assert.deepEqual(result.value.inventory, input.kind === "drop" ? [] : [objectId]);
      assert.equal(BigInt(result.value.revision), expected! + 1n);
    }
    return giftId;
  }

  // Decision: offer one action per visitor over two seconds at every point
  // (25 arrivals per second at 50). Queueing delay counts against the response.
  async function wave(group: Actor[], exit?: string) {
    const start = performance.now();
    const results = await Promise.allSettled(
      group.map(async (actor, index) => {
        const scheduled = start + ((smoke ? 0 : 2_000) * index) / group.length;
        const wait = scheduled - performance.now();
        if (wait > 0) await delay(wait);
        await send(
          actor,
          exit ?? { text: `Hello from ${actor.personaId} at ${sequence}` },
          null,
          scheduled,
        );
      }),
    );
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
  const curve = [];
  for (const count of smoke ? [1] : [1, 10, 25]) {
    const started = performance.now();
    const group = actors.slice(0, count);
    await wave(group, "north");
    await wave(group);
    await wave(group, "south");
    curve.push(point(count, timings, performance.now() - started));
    timings.length = 0;
    await audit.drain();
  }

  const pickup = { kind: "pickup", objectId };
  const drop = { kind: "drop", objectId };
  async function race(group: Actor[]) {
    const results = await Promise.allSettled(
      group.slice(0, 2).map((actor) => send(actor, pickup, revision)),
    );
    const winner = results.findIndex((result) => result.status === "fulfilled");
    const refusals = results.map((result) => result.status === "rejected" && `${result.reason}`);
    assert.notEqual(winner, -1, `nobody won the race: ${refusals.join("; ")}`);
    const loser = results[1 - winner]!;
    assert.equal(loser.status, "rejected");
    assert(loser.reason instanceof JournalRevisionConflictError);
    assert.equal(loser.reason.kind, "partition");
    assert.equal(loser.reason.expected, revision);
    assert.equal(loser.reason.actual, revision + 1n);
    ++revision;
    await send(group[winner]!, drop, revision++);
  }

  const halves = [actors.slice(0, size / 2), actors.slice(size / 2)];
  // All fifty complete an action before the ten-minute clock starts. Every
  // visitor speaks again in the rotation starting after the clock expires.
  await wave(actors);
  await audit.drain();
  const start = performance.now();
  // Pace the object turns to spread five rotations over ten minutes.
  for (let cycle = 0; ; ++cycle) {
    const last = performance.now() - start >= durationMs;
    const cycleStart = performance.now();
    let turn = 0;
    for (const hall of halves) {
      const away = halves.find((group) => group !== hall)!;
      await wave(away, "north");
      await wave(actors);
      await audit.drain();
      await race(hall);
      for (const [i, actor] of hall.entries()) {
        const recipient = hall[(i + 1) % hall.length]!;
        await send(actor, pickup, revision++);
        const giftId = await send(
          actor,
          {
            kind: "give",
            objectId,
            recipient: { kind: "persona", personaId: recipient.personaId },
          },
          revision++,
        );
        await send(recipient, { kind: "accept-gift", giftId }, revision++);
        await send(recipient, drop, revision++);
        if (!last) {
          const due = cycleStart + ((durationMs / 5) * ++turn) / actors.length;
          if (due > performance.now()) await delay(due - performance.now());
        }
      }
      // A gift stays its receiver's after a drop. The last one gives it up for the other hall.
      const release = { kind: "own-release", objectId };
      await send(hall[0]!, release, revision++);
      await wave(away, "south");
      await audit.drain();
    }
    console.log(
      JSON.stringify({ cycle, elapsedMs: performance.now() - start, revision: String(revision) }),
    );
    if (last) break;
  }
  const crowd = point(actors.length, timings, performance.now() - start);
  curve.push(crowd);
  const report = `${JSON.stringify({ mode, curve }, null, 2)}\n`;
  const directory =
    process.env.CI_EVIDENCE_DIR || join(import.meta.dirname, "../../../.qualification");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, smoke ? "visitor-crowd-smoke.json" : "visitor-crowd.json"),
    report,
  );
  process.stdout.write(report);
  const p95 = crowd.p95Ms;
  await audit.finish();
  if (!smoke) assert(p95 <= 1_000, `50 visitors exceeded one second at p95: ${p95} ms`);
}
