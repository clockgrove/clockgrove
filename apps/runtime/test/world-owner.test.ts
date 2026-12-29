// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 0.3
// test-claim: Accepts the canonical envelope and makes all epoch, scope and authenticated identity
//   bytes significant
import { readFileSync } from "node:fs";
import {
  CanonicalNodeError,
  createTimelineClockPolicy,
  encodeCanonicalNode,
  executeWorldCommand,
  InMemoryRuntimeLogger,
  JournalRevisionConflictError,
  releaseRuntimeLogger,
  transitionTimelineClockPolicy,
  type WorldCommandPorts,
  type WorldCommandRequest,
  type WorldCommandResult,
  type WorldLearningRead,
} from "@clockgrove/application";
import { ContractDecodeError, decodeOpaqueId } from "@clockgrove/contracts";
import {
  DEFAULT_BELIEF_POLICY,
  DEFAULT_RELATIONSHIP_POLICY,
  perceptionPolicyOf,
} from "@clockgrove/kernel";
import { expect, it, vi } from "vitest";
import { OwnerMailbox, SPACE_MAILBOX_BOUNDS } from "../src/mailbox.js";
import { PlacePacer } from "../src/place-pace.js";
import { type RuntimeOwnerBindings, RuntimeWorker } from "../src/worker.js";
import {
  decodeWorldCommandInput,
  ownerLogIds,
  unwrapWorldCommandRpc,
  worldBeliefPolicy,
  worldCommandBytes,
  worldCommandRpc,
  worldRelationshipPolicy,
} from "../src/world-commands.js";
import { authenticationFixture } from "./auth-fixture.js";
import { trustedTestContext } from "./trusted-context.js";
import { advanceCommand, testWorld } from "./world-fixture.js";

it("accepts the canonical envelope and makes all epoch, scope and authenticated identity bytes significant", async () => {
  const world = await testWorld();
  const space = world.birth.spaces[0];
  if (space === undefined) throw new Error("fixture world requires a space");
  const scope = {
    tenantId: world.birth.world.tenantId,
    worldId: world.birth.world.worldId,
    timelineId: world.birth.world.timelineId,
    spaceId: space.spaceId,
  };
  const command = { ...advanceCommand(world, "boundary-command", 123n, null), schemaVersion: 2 };
  const envelope = {
    schemaVersion: 1,
    ...scope,
    routingEpoch: "7",
    authorityEpoch: "8",
    command: encodeCanonicalNode(command),
  };
  for (const type of ["confrontation.start", "confrontation.act"])
    expect(() =>
      decodeWorldCommandInput({
        ...envelope,
        command: encodeCanonicalNode({ ...command, type }),
      }),
    ).toThrow(new ContractDecodeError("command.type", "reserved for the local confrontation host"));
  // A grower answers or withdraws a trade only through its own proposal, never a member's command.
  for (const type of ["trade.accept", "trade.withdraw"])
    expect(() =>
      decodeWorldCommandInput({ ...envelope, command: encodeCanonicalNode({ ...command, type }) }),
    ).toThrow(new ContractDecodeError("command", "reserved for actor capability proposals"));
  // Nor can a member make a grower offer its goods to a visitor, on any terms.
  const offer = (to: object) => () =>
    decodeWorldCommandInput({
      ...envelope,
      command: encodeCanonicalNode({ ...command, type: "trade.offer", payload: to }),
    });
  expect(offer({ schemaVersion: 1, toPersonaId: "persona.a" })).toThrow(
    new ContractDecodeError("command", "reserved for actor capability proposals"),
  );
  expect(offer({ schemaVersion: 1, toActorId: "wick.corwin" })).not.toThrow();
  const decoded = decodeWorldCommandInput(envelope);
  expect(decoded).toEqual({ scope, command, epochs: { routingEpoch: 7n, authorityEpoch: 8n } });
  expect(decoded.command.payload).toEqual({
    schemaVersion: 1,
    targetTime: 123n,
    maxInputs: 64,
    maxEvents: 256,
  });
  const accepted = worldCommandBytes(decoded, "principal-a");
  for (const changed of [
    decodeWorldCommandInput({ ...envelope, routingEpoch: "8" }),
    decodeWorldCommandInput({ ...envelope, authorityEpoch: "9" }),
    decodeWorldCommandInput({
      ...envelope,
      command: encodeCanonicalNode({
        ...command,
        context: { ...command.context, requestId: "changed" },
      }),
    }),
  ])
    expect(worldCommandBytes(changed, "principal-a")).not.toEqual(accepted);
  expect(worldCommandBytes(decoded, "principal-b")).not.toEqual(accepted);
  for (const invalid of [
    { ...envelope, schemaVersion: 2 },
    { ...envelope, context: { grants: ["runtime:world-command"] } },
    { ...envelope, principalId: "caller" },
    { ...envelope, routingEpoch: "01" },
    { ...envelope, routingEpoch: "-1" },
    { ...envelope, routingEpoch: "+1" },
    { ...envelope, routingEpoch: 1 },
    { ...envelope, authorityEpoch: "1.0" },
    { ...envelope, tenantId: "another-tenant" },
    { ...envelope, worldId: "another-world" },
    { ...envelope, timelineId: "another-timeline" },
    {
      ...envelope,
      command: encodeCanonicalNode({ ...command, commandId: "trusted:continue:client:1" }),
    },
    { ...envelope, command: encodeCanonicalNode({ ...command, extra: true }) },
  ])
    expect(() => decodeWorldCommandInput(invalid)).toThrow(ContractDecodeError);
  expect(() => decodeWorldCommandInput({ ...envelope, command })).toThrow(CanonicalNodeError);
  expect(() => decodeWorldCommandInput({ ...envelope, command: ["bigint", "01"] })).toThrow(
    ContractDecodeError,
  );
});

it.each(["decided", "undecided"])(
  "keeps accepted caller attribution outside world authority: %s",
  async (phase) => {
    const authority = authenticationFixture();
    if (phase === "decided") {
      authority.removeWorld();
      authority.removeWorkspace();
    }
    const context = trustedTestContext();
    if (
      context.worldId === undefined ||
      context.timelineId === undefined ||
      context.spaceId === undefined
    )
      throw new Error("fixture requires world scope");
    const scope = {
      tenantId: context.tenantId,
      worldId: context.worldId,
      timelineId: context.timelineId,
      spaceId: context.spaceId,
    };
    const world = await testWorld();
    const command = {
      ...advanceCommand(world, "stored-exact", 123n, null),
      attribution: {
        principalId: "caller-supplied-principal",
        worldMembershipId: "caller-supplied-membership",
        personaId: "caller-supplied-persona",
        effectiveActorId: "caller-supplied-actor",
        causalRootActionId: "caller-supplied-action",
      },
      target: {
        version: 1,
        tenantId: scope.tenantId,
        worldId: scope.worldId,
        timelineId: scope.timelineId,
        kind: "world",
        id: scope.worldId,
      },
    };
    const stored: WorldCommandResult =
      phase === "decided"
        ? {
            commandId: decodeOpaqueId("stored-exact", "CommandId"),
            outcome: "committed",
            value: {
              status: "committed",
              revision: "9",
              simulationTime: "123",
              complete: false,
              eventCount: 0,
              stateHash: "a".repeat(64),
            },
            events: [],
          }
        : {
            commandId: decodeOpaqueId("stored-exact", "CommandId"),
            outcome: "rejected",
            value: { status: "denied", reasonCode: "runtime-grant-missing" },
            events: [],
          };
    const submit = vi.fn(async () => {
      throw new Error("decided retry must not execute");
    });
    const deny = vi.fn(async () => stored);
    const getSpace = vi.fn(() => {
      throw new Error("decided retry must not construct an owner");
    });
    const prepare = vi.fn(async () => ({
      tenantMember: true,
      ready: true,
      ...(phase === "decided" ? { stored } : {}),
    }));
    const response = await new RuntimeWorker(authority.authenticator, {
      getSpace,
      worldCommands: { prepare, submit, deny },
    }).fetch(
      new Request("http://runtime.test/v1/runtime/commands", {
        method: "POST",
        headers: { authorization: "Bearer valid", "content-type": "application/json" },
        body: JSON.stringify({
          schemaVersion: 1,
          ...scope,
          routingEpoch: "1",
          authorityEpoch: "1",
          command: encodeCanonicalNode(command),
        }),
      }),
    );
    expect(response.status).toBe(phase === "decided" ? 200 : 403);
    expect(await response.json()).toEqual(encodeCanonicalNode(stored));
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(authority.worldResolutions()).toBe(phase === "decided" ? 0 : 1);
    expect(submit).toHaveBeenCalledTimes(0);
    expect(deny).toHaveBeenCalledTimes(phase === "decided" ? 0 : 1);
    if (phase === "undecided")
      expect(deny).toHaveBeenCalledWith(
        { scope, command, epochs: { routingEpoch: 1n, authorityEpoch: 1n } },
        context.principalId,
        {
          reasonCode: "runtime-grant-missing",
          inputs: {
            principalId: context.principalId,
            worldMembershipId: "world-membership",
            personaId: "world-persona",
            roles: [],
            grants: ["runtime:no-op"],
            privacyCeiling: context.privacyCeiling,
            callerKind: "person",
            authentication: {
              method: "issuer-token",
              issuer: "test-auth",
              authenticatedAt: 100,
              expiresAt: 200,
            },
          },
        },
      );
    expect(getSpace).toHaveBeenCalledTimes(0);
  },
);

it("logs a failed world command once, at the owner, with its IDs and a redacted cause", async () => {
  const authority = authenticationFixture();
  authority.setWorldGrants([decodeOpaqueId("runtime:world-command", "GrantRef")]);
  const context = trustedTestContext();
  const scope = {
    tenantId: context.tenantId,
    worldId: context.worldId,
    timelineId: context.timelineId,
    spaceId: context.spaceId,
  };
  const logger = new InMemoryRuntimeLogger();
  // A connection string, a libpq password, OAuth and API-key parameters, an API-key header and a JSON
  // password field in the cause; none may reach the log.
  const secret = ["fixture", "secret"].join("-");
  const leaked = new URL("postgres://rt@db.test/cg");
  leaked.password = secret;
  const response = await new RuntimeWorker(
    authority.authenticator,
    {
      getSpace: () => {
        throw new Error("world commands do not use the no-op owner");
      },
      worldCommands: {
        prepare: async () => ({ tenantMember: true, ready: true }),
        // The production relay: the owner logs the cause; the Worker answers the relayed failure.
        submit: async (input, trusted) =>
          unwrapWorldCommandRpc(
            await worldCommandRpc(
              logger,
              ownerLogIds(input.scope, trusted, input.command.commandId),
              async (at) => {
                at("route_check");
                at("placement");
                return Promise.reject(
                  // As the Hyperdrive client throws it: its SQLSTATE kept, here permission denied.
                  Object.assign(
                    new Error(
                      [
                        `connect ${leaked} ${["password", secret].join("=")}`,
                        `${["client_secret", secret].join("=")}&${["access_token", secret].join("=")}`,
                        `${["api_key", secret].join("=")} ${["x-api-key", secret].join(": ")}`,
                        JSON.stringify({ user: "rt", ["pass" + "word"]: secret }),
                        // A value holding `,` or `;`, and text after a closing quote, go whole.
                        `${["password", `ab,${secret};${secret}`].join("=")}`,
                        `${["client_secret", `"ab"${secret}`].join("=")}`,
                      ].join(" "),
                    ),
                    { code: "42501" },
                  ),
                );
              },
            ),
          ),
        deny: async () => {
          throw new Error("an authorized command is not denied");
        },
      },
    },
    logger,
  ).fetch(
    new Request("http://runtime.test/v1/runtime/commands", {
      method: "POST",
      headers: { authorization: "Bearer valid", "content-type": "application/json" },
      body: JSON.stringify({
        schemaVersion: 1,
        ...scope,
        routingEpoch: "1",
        authorityEpoch: "1",
        command: encodeCanonicalNode({
          ...advanceCommand(await testWorld(), "failed-command", 1n, null),
          target: {
            version: 1,
            tenantId: scope.tenantId,
            worldId: scope.worldId,
            timelineId: scope.timelineId,
            kind: "world",
            id: scope.worldId,
          },
        }),
      }),
    }),
  );
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: "world_command_failed" });
  // The owner's failure record carries the cause; the Worker's answered record only its class.
  const [{ timestamp, error, ...record }, answered] = JSON.parse(JSON.stringify(logger.records));
  const ids = {
    ...scope,
    correlationId: "correlation-failed-command",
    requestId: "failed-command",
    commandId: "failed-command",
  };
  const failure = { failureClass: "internal", retryable: false };
  // The last step the owner began names where the cause was thrown.
  expect(record).toEqual({
    schemaVersion: 11,
    level: "error",
    event: "world_owner_failed",
    ...ids,
    ...failure,
    site: "placement",
  });
  expect(new Date(timestamp).toISOString()).toBe(timestamp);
  expect([error.name, error.message]).toEqual([
    "Error",
    `connect [url] password=[redacted] client_secret=[redacted]&access_token=[redacted] api_key=[redacted] x-api-key: [redacted] {"user":"rt","${"pass"}word":"[redacted]"} password=[redacted] client_secret=[redacted]`,
  ]);
  expect(error.stack).not.toContain(secret);
  expect(error.sqlState).toBe("42501");
  expect({ ...answered, timestamp: undefined }).toEqual({
    schemaVersion: 11,
    level: "warn",
    event: "world_command_answered",
    traceId: expect.stringMatching(/^[0-9a-f]{32}$/u),
    ...ids,
    authorization: "authorized",
    outcome: "failed",
    code: "world_command_failed",
    status: 500,
    routingEpoch: 1,
    ...failure,
  });
  expect(logger.records.length).toBe(2);
});

it("names a failed world command's fixed-vocabulary cause to an operator, and only its code to others", async () => {
  const authority = authenticationFixture();
  const context = trustedTestContext();
  const scope = {
    tenantId: context.tenantId,
    worldId: context.worldId,
    timelineId: context.timelineId,
    spaceId: context.spaceId,
  };
  const world = await testWorld();
  const secret = ["fixture", "secret"].join("-");
  // As pg throws a server error: a severity, a SQLSTATE, and the name `error` (not reportable).
  const postgres = (code: string) =>
    Object.assign(new Error(`relation clockgrove.${secret} ${secret}`), {
      name: "error",
      severity: "ERROR",
      code,
    });
  class FixtureSecretError extends Error {
    override name = `FixtureSecretError ${secret}`;
  }
  const send = async (commandId: string, cause: unknown, where: "owner" | "worker") => {
    const reject = () => Promise.reject(cause);
    const response = await new RuntimeWorker(
      authority.authenticator,
      {
        getSpace: () => {
          throw new Error("world commands do not use the no-op owner");
        },
        worldCommands: {
          prepare: async () => ({ tenantMember: true, ready: true }),
          submit: async (input, trusted) =>
            where === "worker"
              ? reject()
              : unwrapWorldCommandRpc(
                  await worldCommandRpc(
                    new InMemoryRuntimeLogger(),
                    ownerLogIds(input.scope, trusted, input.command.commandId),
                    reject,
                  ),
                ),
          deny: async () => {
            throw new Error("an authorized command is not denied");
          },
        },
      },
      new InMemoryRuntimeLogger(),
    ).fetch(
      new Request("http://runtime.test/v1/runtime/commands", {
        method: "POST",
        headers: { authorization: "Bearer valid", "content-type": "application/json" },
        body: JSON.stringify({
          schemaVersion: 1,
          ...scope,
          routingEpoch: "1",
          authorityEpoch: "1",
          command: encodeCanonicalNode({
            ...advanceCommand(world, commandId, 1n, null),
            target: {
              version: 1,
              tenantId: scope.tenantId,
              worldId: scope.worldId,
              timelineId: scope.timelineId,
              kind: "world",
              id: scope.worldId,
            },
          }),
        }),
      }),
    );
    expect(response.status).toBe(500);
    return response.json();
  };
  const failed = (detail: Record<string, string>) => ({ error: "world_command_failed", ...detail });

  // A caller holding `runtime:world-operate`: the class, a server SQLSTATE, a platform error's name.
  authority.setWorldGrants(
    ["runtime:world-command", "runtime:world-operate"].map((grant) =>
      decodeOpaqueId(grant, "GrantRef"),
    ),
  );
  expect(await send("owner-lock", postgres("55P03"), "owner")).toEqual(
    failed({ failureClass: "lock_timeout", sqlState: "55P03" }),
  );
  expect(await send("owner-denied", postgres("42501"), "owner")).toEqual(
    failed({ failureClass: "internal", sqlState: "42501" }),
  );
  expect(await send("worker-denied", postgres("42501"), "worker")).toEqual(
    failed({ failureClass: "internal", sqlState: "42501" }),
  );
  expect(await send("owner-defect", new TypeError(secret), "owner")).toEqual(
    failed({ failureClass: "internal", errorName: "TypeError" }),
  );
  // An unknown cause, or a SQLSTATE-shaped code the server did not send, names only its class.
  expect(await send("owner-unknown", new FixtureSecretError(secret), "owner")).toEqual(
    failed({ failureClass: "internal" }),
  );
  expect(
    await send(
      "owner-unsent",
      Object.assign(new FixtureSecretError(secret), { code: "XX000" }),
      "owner",
    ),
  ).toEqual(failed({ failureClass: "internal" }));

  // Any other caller gets the stable code alone.
  authority.setWorldGrants([decodeOpaqueId("runtime:world-command", "GrantRef")]);
  expect(await send("plain-lock", postgres("55P03"), "owner")).toEqual(failed({}));
  expect(await send("plain-defect", new TypeError(secret), "worker")).toEqual(failed({}));
});

it("answers 503 database_unavailable when PostgreSQL is unreachable, in the owner or in the Worker", async () => {
  const authority = authenticationFixture();
  authority.setWorldGrants([decodeOpaqueId("runtime:world-command", "GrantRef")]);
  const context = trustedTestContext();
  const scope = {
    tenantId: context.tenantId,
    worldId: context.worldId,
    timelineId: context.timelineId,
    spaceId: context.spaceId,
  };
  // What the Hyperdrive client throws once its connection is gone: SQLSTATE class 08 or 57.
  const lost = (code: string) => Object.assign(new Error("PostgreSQL connection failed"), { code });
  const world = await testWorld();
  const send = async (
    commandId: string,
    worldCommands: Pick<NonNullable<RuntimeOwnerBindings["worldCommands"]>, "prepare" | "submit">,
  ) => {
    const logger = new InMemoryRuntimeLogger();
    const response = await new RuntimeWorker(
      authority.authenticator,
      {
        getSpace: () => {
          throw new Error("world commands do not use the no-op owner");
        },
        worldCommands: {
          ...worldCommands,
          deny: async () => {
            throw new Error("an authorized command is not denied");
          },
        },
      },
      logger,
    ).fetch(
      new Request("http://runtime.test/v1/runtime/commands", {
        method: "POST",
        headers: { authorization: "Bearer valid", "content-type": "application/json" },
        body: JSON.stringify({
          schemaVersion: 1,
          ...scope,
          routingEpoch: "1",
          authorityEpoch: "1",
          command: encodeCanonicalNode({
            ...advanceCommand(world, commandId, 1n, null),
            target: {
              version: 1,
              tenantId: scope.tenantId,
              worldId: scope.worldId,
              timelineId: scope.timelineId,
              kind: "world",
              id: scope.worldId,
            },
          }),
        }),
      }),
    );
    const records = JSON.parse(JSON.stringify(logger.records)) as Record<string, unknown>[];
    return {
      status: response.status,
      body: await response.json(),
      records: records.map(({ event, level, code, status, outcome, failureClass, retryable }) => ({
        event,
        level,
        code,
        status,
        outcome,
        failureClass,
        retryable,
      })),
    };
  };
  const unavailable = { status: 503, body: { error: "database_unavailable" } };
  const answered = {
    event: "world_command_answered",
    level: "warn",
    code: "database_unavailable",
    status: 503,
    outcome: "unavailable",
    failureClass: "database_unavailable",
    retryable: true,
  };
  const failed = (event: string) => ({
    event,
    level: "error",
    code: undefined,
    status: undefined,
    outcome: undefined,
    failureClass: "database_unavailable",
    retryable: true,
  });

  // In the owner, through the production relay: the owner logs the cause once.
  expect(
    await send("owner-connection-lost", {
      prepare: async () => ({ tenantMember: true, ready: true }),
      submit: async (input, trusted) =>
        unwrapWorldCommandRpc(
          await worldCommandRpc(
            new InMemoryRuntimeLogger(),
            ownerLogIds(input.scope, trusted, input.command.commandId),
            () => Promise.reject(lost("57P01")),
          ),
        ),
    }),
  ).toEqual({ ...unavailable, records: [answered] });

  // In the Worker, before the owner: the Worker caught the cause, so it logs it.
  expect(
    await send("worker-connection-lost", {
      prepare: () => Promise.reject(lost("08006")),
      submit: async () => {
        throw new Error("a command whose preparation failed is not submitted");
      },
    }),
  ).toEqual({
    ...unavailable,
    records: [failed("world_command_failed"), answered],
  });
});

it("answers each world command with one record: committed, replayed, refused, conflicting", async () => {
  const authority = authenticationFixture();
  authority.setWorldGrants([decodeOpaqueId("runtime:world-command", "GrantRef")]);
  const { tenantId, worldId, timelineId, spaceId } = trustedTestContext();
  const scope = { tenantId, worldId, timelineId, spaceId };
  const world = await testWorld();
  const sink = new InMemoryRuntimeLogger();
  const logger = releaseRuntimeLogger(sink, { codeVersion: "test", environment: "ci" });
  const stored = new Map<string, WorldCommandResult>();
  const worker = new RuntimeWorker(
    authority.authenticator,
    {
      getSpace: () => {
        throw new Error("world commands do not use the no-op owner");
      },
      worldCommands: {
        prepare: async (input) => {
          const result = stored.get(input.command.commandId);
          return {
            tenantMember: input.command.commandId !== "outsider-command",
            ready: true,
            ...(result === undefined ? {} : { stored: result }),
          };
        },
        submit: async (input, trusted) =>
          unwrapWorldCommandRpc(
            await worldCommandRpc(
              logger,
              ownerLogIds(input.scope, trusted, input.command.commandId),
              async () => {
                if (input.command.commandId === "stale-command")
                  throw new JournalRevisionConflictError("routing-epoch", 4, 5);
                if (input.command.commandId === "racing-command")
                  throw new JournalRevisionConflictError("partition", 3n, 9n);
                const result: WorldCommandResult = {
                  commandId: input.command.commandId,
                  outcome: "committed",
                  value: {
                    status: "committed",
                    revision: "9",
                    simulationTime: "1",
                    complete: true,
                    eventCount: 0,
                    stateHash: "a".repeat(64),
                  },
                  events: [],
                };
                stored.set(input.command.commandId, result);
                return result;
              },
            ),
          ),
        deny: async () => {
          throw new Error("no command here is denied by a recorded decision");
        },
      },
    },
    logger,
  );
  const send = (commandId: string) =>
    worker.fetch(
      new Request("http://runtime.test/v1/runtime/commands", {
        method: "POST",
        headers: { authorization: "Bearer valid", "content-type": "application/json" },
        body: JSON.stringify({
          schemaVersion: 1,
          ...scope,
          routingEpoch: "4",
          authorityEpoch: "4",
          command: encodeCanonicalNode({
            ...advanceCommand(world, commandId, 1n, null),
            target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
          }),
        }),
      }),
    );
  const statuses: number[] = [];
  for (const commandId of [
    "logged-command",
    "logged-command",
    "outsider-command",
    "stale-command",
    "racing-command",
  ])
    statuses.push((await send(commandId)).status);
  expect(statuses).toEqual([200, 200, 403, 409, 409]);
  const record = (commandId: string, fields: Record<string, unknown>) => ({
    schemaVersion: 11,
    level: "info",
    event: "world_command_answered",
    traceId: expect.stringMatching(/^[0-9a-f]{32}$/u),
    ...scope,
    correlationId: `correlation-${commandId}`,
    requestId: commandId,
    commandId,
    routingEpoch: 4,
    codeVersion: "test",
    environment: "ci",
    ...fields,
  });
  expect(sink.records.map(({ timestamp, ...rest }) => rest)).toEqual([
    record("logged-command", {
      authorization: "authorized",
      outcome: "committed",
      status: 200,
      revision: 9,
    }),
    // The exact retry is answered from the stored receipt before authorization.
    record("logged-command", {
      authorization: "not_evaluated",
      outcome: "replayed",
      status: 200,
      revision: 9,
    }),
    record("outsider-command", {
      level: "warn",
      authorization: "denied",
      outcome: "refused",
      code: "authorization_refused",
      status: 403,
    }),
    // A stale routing epoch and a partition revision race are told apart by their class.
    record("stale-command", {
      level: "warn",
      authorization: "authorized",
      outcome: "conflict",
      code: "world_command_conflict",
      status: 409,
      failureClass: "epoch_conflict",
      retryable: true,
    }),
    record("racing-command", {
      level: "warn",
      authorization: "authorized",
      outcome: "conflict",
      code: "world_command_conflict",
      status: 409,
      failureClass: "revision_conflict",
      retryable: true,
    }),
  ]);
});

const policy = (name: string, id: string) => ({
  id,
  version: 1,
  value: JSON.parse(
    readFileSync(
      new URL(`../../../worlds/fixture/reference/resources/policies/${name}.json`, import.meta.url),
      "utf8",
    ),
  ) as unknown,
});
const perception = policy("perception", "fixture.perception");
const belief = policy("belief", "fixture.belief");
const optedOut = {
  ...belief,
  id: "fixture.belief-off",
  value: { ...(belief.value as Record<string, unknown>), learning: "off" },
};

// Issue 498 (owner decision: learning is opt-out): the native owner resolves a world's belief policy
// as the scenario engine does. A perception world without a belief-policy resource learns under the
// default; one that opts out learns nothing; a world with no perception policy gets no policy.
it("resolves a world's belief policy as the scenario engine does", () => {
  const both = [perception, belief];
  expect(worldBeliefPolicy(perceptionPolicyOf(both), both)?.policyVersion).toBe("fixture.belief@1");
  expect(worldBeliefPolicy(perceptionPolicyOf([perception]), [perception])).toEqual(
    DEFAULT_BELIEF_POLICY,
  );
  const off = [perception, optedOut];
  expect(worldBeliefPolicy(perceptionPolicyOf(off), off)?.learning).toBe(false);
  expect(worldBeliefPolicy(undefined, [belief])).toBeUndefined();
  expect(worldBeliefPolicy(undefined, [])).toBeUndefined();
});

// Issue 542 (decided): relationships resolve as the scenario engine resolves them: on by default,
// off when the world opts out, nothing for a world with no perception policy.
it("resolves a world's relationship policy as the scenario engine does", () => {
  const relationship = policy("relationship", "fixture.relationship");
  const both = [perception, relationship];
  expect(worldRelationshipPolicy(perceptionPolicyOf(both), both)?.policyVersion).toBe(
    "fixture.relationship@1",
  );
  expect(worldRelationshipPolicy(perceptionPolicyOf([perception]), [perception])).toEqual(
    DEFAULT_RELATIONSHIP_POLICY,
  );
  const off = [
    perception,
    { ...relationship, value: { ...(relationship.value as object), relationships: "off" } },
  ];
  expect(worldRelationshipPolicy(perceptionPolicyOf(off), off)?.relationships).toBe(false);
  expect(worldRelationshipPolicy(undefined, [relationship])).toBeUndefined();
});

// Issue 498 (owner decision: learning is opt-out): a perception-only world asks the journal for the
// learned read of its learners, as one declaring both does; one whose belief policy opts out asks for
// none, so its commands run no extra statement.
it("asks the journal for the learned read of a perception-only world's learners", async () => {
  const world = await testWorld();
  const space = world.birth.spaces[0];
  if (space === undefined) throw new Error("fixture world requires a space");
  const asked = async (resources: readonly (typeof perception)[]) => {
    const declared = perceptionPolicyOf(resources);
    if (declared === undefined) throw new Error("the fixture declares perception");
    const reads: (WorldLearningRead | undefined)[] = [];
    const ports: WorldCommandPorts = {
      journal: {
        async executeWorldCommand(_request, _step, learning) {
          if (learning) {
            expect(learning).toEqual({
              actorIds: [],
              through: 123n,
              decides: expect.any(Function),
            });
            const candidates = [...declared.actors, "fixture.undeclared"];
            reads.push({ actorIds: candidates.filter((id) => learning.decides?.(id)) });
          } else reads.push(undefined);
          throw new Error("stop before the transaction");
        },
      },
      behavior: { behaviorFor: async () => ({}) as never },
      perception: {
        policyFor: async () => declared,
        beliefPolicyFor: async () => worldBeliefPolicy(declared, resources),
      },
    };
    const command = advanceCommand(world, "learning-read", 123n, null);
    await expect(
      executeWorldCommand(
        {
          authorization: {} as WorldCommandRequest["authorization"],
          command,
          commandBytes: new Uint8Array(),
          route: {} as WorldCommandRequest["route"],
          authorityDecision: { outcome: "allow" } as WorldCommandRequest["authorityDecision"],
        },
        ports,
      ),
    ).rejects.toThrow("stop before the transaction");
    return { reads, actors: declared.actors };
  };
  const perceptionOnly = await asked([perception]);
  expect(perceptionOnly.actors.length).toBeGreaterThan(0);
  expect(perceptionOnly.reads).toEqual([{ actorIds: perceptionOnly.actors }]);
  const both = await asked([perception, belief]);
  expect(both.reads).toEqual([{ actorIds: both.actors }]);
  const off = await asked([perception, optedOut]);
  expect(off.reads).toEqual([undefined]);
});

it("starts waiting acts before the clock's waiting work, in the order they came, and drops neither; a hand-over keeps its turn, and no read goes ahead", async () => {
  const mailbox = new OwnerMailbox({
    bounds: () => SPACE_MAILBOX_BOUNDS,
    failed: () => undefined,
    retain: () => undefined,
  });
  const started: string[] = [];
  const running = Promise.withResolvers<void>();
  const entry = (
    name: string,
    kind: "alarm" | "command" | "inspect",
    clockKey?: string,
    inTurn?: true,
  ) =>
    mailbox.admit(
      {
        kind,
        ...(kind === "command" && { act: true }),
        ...(clockKey && { clockKey }),
        ...(inTurn && { inTurn }),
      },
      async () => {
        started.push(name);
        if (name === "running") await running.promise;
        return name;
      },
    );
  const answers = [
    entry("running", "command"),
    entry("clock 1", "alarm", "one"),
    entry("act 1", "command"),
    entry("clock 2", "alarm", "two"),
    entry("act 2", "command"),
    entry("hand-over", "alarm", "three", true),
    entry("act 3", "command"),
    entry("read 1", "inspect"),
    entry("clock 3", "alarm", "four"),
    entry("read 2", "inspect"),
  ];
  running.resolve();
  expect(await Promise.all(answers)).toEqual([
    "running",
    "clock 1",
    "act 1",
    "clock 2",
    "act 2",
    "hand-over",
    "act 3",
    "read 1",
    "clock 3",
    "read 2",
  ]);
  expect(started).toEqual([
    "running",
    "act 1",
    "act 2",
    "hand-over",
    "act 3",
    "clock 1",
    "clock 2",
    "read 1",
    "clock 3",
    "read 2",
  ]);
});

const paced = (speedPercent: number, more: object = {}) => ({
  ...createTimelineClockPolicy(
    {
      epoch: 0n,
      wallEpoch: "1970-01-01T00:00:00.000Z",
      simulationMillisecondsPerWallMillisecond: 1,
      decisionIntervalMs: 100n,
    },
    0n,
    0n,
  ),
  running: true,
  pace: { speedPercent, simulationAnchor: 0n, wallAnchor: 1_000n },
  ...more,
});

it("catches up with the world's clock for good, however late each change of speed is recorded", () => {
  const pacer = new PlacePacer();
  let policy = paced(100);
  const changes: [number, number][] = [];
  for (let second = 1; second <= 30; second += 1) {
    const now = BigInt(second * 1_000);
    const change = pacer.look({ policy, nextDueAt: null, simulationTime: 0n }, 0, now);
    if (change === undefined) continue;
    const { speedPercent, placeTime } = change;
    changes.push([second, speedPercent]);
    const command = { type: "SetPlaceSpeed", schemaVersion: 1, speedPercent, placeTime } as const;
    policy = transitionTimelineClockPolicy(policy, command, 0n, now + 10n) as typeof policy;
  }
  // A second behind, it runs a quarter faster for four seconds.
  expect(changes).toEqual([
    [6, 125],
    [11, 100],
  ]);
  expect(policy).not.toHaveProperty("pace");
});

it("refuses new acts at the slowest speed for as long as the place is behind, whenever it last looked", () => {
  const pacer = new PlacePacer();
  const policy = paced(50, { slowestSpeedPercent: 50 });
  const behind = { policy, nextDueAt: 0n, simulationTime: 0n };
  for (const now of [4_000n, 6_000n]) expect(pacer.look(behind, 0, now)).toBeUndefined();
  expect(pacer.retryAfterSeconds(behind, 0, 6_000n)).toBe(5);
  expect(pacer.retryAfterSeconds(behind, 0, 11_000n)).toBe(10);
  // Its work done, its clock paused or its owner letting it run slower: it takes acts again.
  expect(pacer.retryAfterSeconds({ policy, nextDueAt: 5_000n }, 0, 11_000n)).toBeUndefined();
  for (const other of [{ running: false }, { slowestSpeedPercent: 25 }])
    expect(
      pacer.retryAfterSeconds({ policy: { ...policy, ...other }, nextDueAt: 0n }, 0, 11_000n),
    ).toBeUndefined();
});

it("refuses new acts from the moment it slows to the slowest speed, until its waiting acts have started", () => {
  const pacer = new PlacePacer();
  const at = (speedPercent: number, nextDueAt: bigint) => ({
    policy: paced(speedPercent, { slowestSpeedPercent: 50 }),
    nextDueAt,
    simulationTime: 0n,
  });
  expect(pacer.look(at(100, 9_000n), 3_000, 4_000n)).toBeUndefined();
  expect(pacer.retryAfterSeconds(at(100, 9_000n), 3_000, 4_000n)).toBeUndefined();
  expect(pacer.look(at(100, 9_000n), 5_000, 6_000n)).toMatchObject({ speedPercent: 50 });
  // Not recorded yet, or not at all: the place still runs at the world's speed.
  expect(pacer.retryAfterSeconds(at(100, 9_000n), 5_000, 6_000n)).toBeUndefined();
  expect(pacer.retryAfterSeconds(at(50, 9_000n), 5_000, 6_000n)).toBe(5);
  expect(pacer.look(at(50, 9_000n), 5_000, 6_100n)).toBeUndefined();
  expect(pacer.retryAfterSeconds(at(50, 9_000n), 5_100, 6_100n)).toBe(6);
  expect(pacer.retryAfterSeconds(at(50, 9_000n), 0, 6_100n)).toBeUndefined();
  // A step that stops short of the slowest speed refuses nothing.
  const slower = new PlacePacer();
  const far = { ...at(100, 9_000n), policy: paced(100, { slowestSpeedPercent: 25 }) };
  for (const now of [4_000n, 6_000n]) slower.look(far, 5_000, now);
  expect(slower.full).toBe(false);
});
