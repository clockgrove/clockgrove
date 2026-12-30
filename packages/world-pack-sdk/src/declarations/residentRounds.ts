import type { PolicyReading, VisitorDeclaration } from "../declaration.js";
import { checkGroup, fail, isFaulty, readableEntries, unreadIn } from "../errors.js";
import { flag, list } from "../validation/policy-fields.js";
import { exact, isRecord, nonNegativeInteger, text } from "../validation/shape.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    residentRounds: { policy: "residentRounds" };
  }
}

declare module "../visitor-policy.js" {
  interface VisitorPolicy {
    readonly residentRounds?: readonly ResidentRound[];
  }
}

type Step =
  | { readonly kind: "inspect" }
  | { readonly kind: "go"; readonly exit: string }
  | { readonly kind: "take" | "drop"; readonly objectId: string }
  | { readonly kind: "strike"; readonly objectId: string; readonly targetId?: string }
  | { readonly kind: "give"; readonly objectId: string; readonly recipientId: string }
  | { readonly kind: "swap"; readonly objectId: string; readonly leaveId: string };

interface ResidentRound {
  readonly actorId: string;
  readonly startSpaceId: string;
  readonly intervalMs: number;
  readonly repeat?: boolean;
  readonly learnFromDrops?: boolean;
  readonly attendAtConfidence?: number;
  readonly steps: readonly Step[];
}

function readStep(value: unknown, at: string, actorId: string, reading: PolicyReading): Step {
  const kind = isRecord(value) ? value.kind : undefined;
  if (kind === "inspect") {
    exact(value, ["kind"], [], at, "INVALID_POLICY");
    return { kind };
  }
  if (kind === "go") {
    const raw = exact(value, ["kind", "exit"], [], at, "INVALID_POLICY");
    return { kind, exit: text(raw.exit, at + ".exit", "INVALID_POLICY") };
  }
  if (kind !== "strike" && kind !== "take" && kind !== "drop" && kind !== "give" && kind !== "swap")
    fail("INVALID_POLICY", at + ".kind", "expected inspect, go, take, drop, strike, give or swap");
  const fields = ["kind", "objectId"];
  if (kind === "give") fields.push("recipientId");
  if (kind === "swap") fields.push("leaveId");
  const raw = exact(value, fields, kind === "strike" ? ["targetId"] : [], at, "INVALID_POLICY");
  function other(field: string) {
    const id = text(raw[field], at + "." + field, "INVALID_POLICY");
    if (id === actorId || !reading.entityIds.has(id))
      reading.report("INVALID_POLICY", at + "." + field, "expected another visitor entity");
    return id;
  }
  const objectId = other("objectId");
  if (kind === "strike") {
    const steps = reading.policy.playerNeeds?.harmSteps;
    if (!steps?.blow)
      reading.report(
        "INVALID_POLICY",
        at + ".kind",
        "a strike requires playerNeeds.harmSteps.blow",
      );
    if (Object.hasOwn(raw, "targetId")) {
      const targetId = other("targetId");
      if (targetId === objectId || !steps?.residents)
        reading.report(
          "INVALID_POLICY",
          at + ".targetId",
          "expected permission to hurt a distinct resident",
        );
      return { kind, objectId, targetId };
    }
    return { kind, objectId };
  }
  if (kind === "give") {
    const recipientId = other("recipientId");
    const accepts =
      unreadIn(reading.policy).has("mobility") ||
      reading.policy.mobility?.acceptsGifts.includes(recipientId);
    if (recipientId === objectId || !accepts)
      reading.report("INVALID_POLICY", at + ".recipientId", "expected a distinct gift recipient");
    return { kind, objectId, recipientId };
  }
  if (kind === "swap") {
    const leaveId = other("leaveId");
    if (leaveId === objectId)
      reading.report("INVALID_POLICY", at + ".leaveId", "expected a different thing to leave");
    return { kind, objectId, leaveId };
  }
  return { kind, objectId };
}

function readRounds(value: unknown, path: string, reading: PolicyReading): ResidentRound[] {
  const { policy, entityIds, spaceIds } = reading;
  const unread = unreadIn(policy);
  if ((["livingOnly", "carrying", "mobility"] as const).some((k) => !policy[k] && !unread.has(k)))
    fail("INVALID_POLICY", path, "resident rounds require livingOnly, carrying and mobility");
  const rounds = list(value, path);
  if (!rounds.length) fail("INVALID_POLICY", path, "expected at least one resident round");
  const actors = new Set<string>();
  const exits = new Map(
    policy.spaces.map((space) => [
      space.id,
      new Map(space.exits.map((exit) => [exit.name, exit.to])),
    ]),
  );
  const broken = new Set(policy.spaces.filter(isFaulty).map(({ id }) => id));
  function readRound(entry: unknown, i: number): ResidentRound {
    const at = path + "[" + i + "]";
    const raw = exact(
      entry,
      ["actorId", "startSpaceId", "intervalMs", "steps"],
      ["repeat", "learnFromDrops", "attendAtConfidence"],
      at,
      "INVALID_POLICY",
    );
    const actorId = text(raw.actorId, at + ".actorId", "INVALID_POLICY");
    if (actors.has(actorId))
      reading.report("INVALID_POLICY", at + ".actorId", "duplicate round for resident");
    actors.add(actorId);
    if (!entityIds.has(actorId))
      reading.report("INVALID_POLICY", at + ".actorId", "expected a visitor entity");
    const startSpaceId = text(raw.startSpaceId, at + ".startSpaceId", "INVALID_POLICY");
    if (!spaceIds.has(startSpaceId))
      reading.report("INVALID_POLICY", at + ".startSpaceId", "expected a visitor space");
    const intervalMs = nonNegativeInteger(raw.intervalMs, at + ".intervalMs", "INVALID_POLICY");
    if (!intervalMs) fail("INVALID_POLICY", at + ".intervalMs", "expected a positive interval");
    const repeat = Object.hasOwn(raw, "repeat") ? flag(raw.repeat, at + ".repeat") : undefined;
    const learnFromDrops =
      Object.hasOwn(raw, "learnFromDrops") && flag(raw.learnFromDrops, at + ".learnFromDrops");
    if (learnFromDrops && !repeat)
      reading.report("INVALID_POLICY", at + ".learnFromDrops", "a learned round must repeat");
    let attendAtConfidence: number | undefined;
    if (Object.hasOwn(raw, "attendAtConfidence")) {
      const field = `${at}.attendAtConfidence`;
      attendAtConfidence = nonNegativeInteger(raw.attendAtConfidence, field, "INVALID_POLICY");
      if (attendAtConfidence < 1 || attendAtConfidence > 10000)
        fail("INVALID_POLICY", field, "expected 1 to 10000 basis points");
    }
    let room = startSpaceId;
    // After a step or a room with a fault, the route is unknown and no later exit is at fault.
    let lost = !spaceIds.has(startSpaceId);
    const items = list(raw.steps, at + ".steps");
    if (!items.length) fail("INVALID_POLICY", at + ".steps", "expected at least one step");
    const parsed = items.map((item, j) => {
      const step = checkGroup(reading.report, () => {
        const here = at + ".steps[" + j + "]";
        const step = readStep(item, here, actorId, reading);
        lost ||= broken.has(room);
        if (step.kind === "go" && !lost) {
          const to = exits.get(room)?.get(step.exit);
          if (!to || to === room || !spaceIds.has(to)) {
            reading.report(
              "INVALID_POLICY",
              here + ".exit",
              "expected an exit to another visitor space from " + room,
            );
          } else room = to;
        }
        return step;
      });
      if (!step) lost = true;
      return step;
    });
    const steps = readableEntries(parsed);
    if (learnFromDrops && parsed[0] && parsed[0].kind !== "inspect")
      reading.report("INVALID_POLICY", at + ".steps", "start a learned round with an inspection");
    if (repeat && !lost && room !== startSpaceId)
      reading.report(
        "INVALID_POLICY",
        at + ".repeat",
        "a repeating round must return to its start",
      );
    return {
      actorId,
      startSpaceId,
      intervalMs,
      ...(repeat === undefined ? {} : { repeat }),
      ...(learnFromDrops && { learnFromDrops }),
      ...(attendAtConfidence !== undefined && { attendAtConfidence }),
      steps,
    };
  }
  return readableEntries(
    rounds.map((entry, i) => checkGroup(reading.report, () => readRound(entry, i))),
  );
}

export const residentRoundsDeclaration: VisitorDeclaration<"residentRounds"> = {
  id: "residentRounds",
  policy: { residentRounds: { read: readRounds } },
};
