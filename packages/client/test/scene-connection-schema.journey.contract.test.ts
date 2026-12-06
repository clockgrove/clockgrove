import { readFile } from "node:fs/promises";
import {
  ContractDecodeError,
  decodeConnectionTicket,
  decodeConnectionTicketRequest,
  decodeSceneClientControl,
  decodeSceneCompatibility,
  decodeSceneServerControl,
  encodeSceneConnectionControl,
} from "@clockgrove/contracts";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it } from "vitest";
import conformance from "../conformance/scenarios.json" with { type: "json" };
import recorded from "./fixtures/scene-messages.json" with { type: "json" };

const definitions = new Ajv2020().addSchema(
  JSON.parse(
    await readFile(
      new URL("../../../docs/protocols/scene-connection.schema.json", import.meta.url),
      "utf8",
    ),
  ),
  "connection",
);
const accepts = (name: string, value: unknown) => {
  const validate = definitions.getSchema(`connection#/$defs/${name}`);
  if (validate === undefined) throw new Error(`schema definition missing: ${name}`);
  return validate(value);
};

it("validates recorded and conformance connection wires in JSON Schema and the SDK", () => {
  for (const session of [recorded.connected, recorded.resumed, recorded.head]) {
    const resume = JSON.parse(session.resume);
    expect(accepts("ClientControl", resume)).toBe(true);
    expect(encodeSceneConnectionControl(decodeSceneClientControl(resume))).toBe(session.resume);
  }
  const sent = conformance.scenarios.flatMap(({ steps }) =>
    steps.flatMap<{ type: string }>((step) =>
      "expectSent" in step ? (step.expectSent ?? []) : [],
    ),
  );
  expect(sent.some((frame) => frame.type === "ack")).toBe(true);
  for (const frame of sent) {
    expect(accepts("ClientControl", frame)).toBe(true);
    expect(JSON.parse(encodeSceneConnectionControl(decodeSceneClientControl(frame)))).toEqual(
      frame,
    );
  }

  const server = [
    ...Object.values(conformance.frames),
    ...recorded.connected.frames,
    ...recorded.head.frames,
  ];
  for (const wire of server) {
    const frame = JSON.parse(wire);
    if (frame.type === "recovery" || frame.type === "disconnect") {
      expect(accepts("ServerControl", frame)).toBe(true);
      expect(accepts("ClientControl", frame)).toBe(false);
      expect(encodeSceneConnectionControl(decodeSceneServerControl(frame))).toBe(wire);
    } else if (frame.type === "snapshot") {
      expect(accepts("Compatibility", frame.payload.compatibility)).toBe(true);
      expect(decodeSceneCompatibility(frame.payload.compatibility)).toEqual(
        frame.payload.compatibility,
      );
    }
  }
});

it("refuses the same invalid connection fields in JSON Schema and TypeScript", () => {
  const ack = {
    protocolVersion: 1,
    type: "ack",
    revision: "9007199254740993",
    connectionVersion: 1,
  };
  expect(accepts("ClientControl", ack)).toBe(true);
  expect(decodeSceneClientControl(ack)).toMatchObject({ revision: 9007199254740993n });
  const scope = conformance.scenarios[0]!.scope;
  const ticket = {
    ticket: "a.o_p-q",
    expiresAt: 40000,
    expiresInMs: 30000,
    authenticationExpiresInMs: 51000,
  };
  expect(accepts("TicketRequest", scope)).toBe(true);
  expect(decodeConnectionTicketRequest(scope)).toEqual(scope);
  expect(accepts("TicketResponse", ticket)).toBe(true);
  expect(decodeConnectionTicket(ticket)).toEqual(ticket);
  const invalid = [
    ["ClientControl", { ...ack, protocolVersion: 2 }, decodeSceneClientControl],
    [
      "ClientControl",
      { ...ack, connectionVersion: Number.MAX_SAFE_INTEGER + 1 },
      decodeSceneClientControl,
    ],
    ["ClientControl", { ...ack, lastAppliedRevision: null }, decodeSceneClientControl],
    ...["-0", "01", "1\n", 1, null].map(
      (revision) => ["ClientControl", { ...ack, revision }, decodeSceneClientControl] as const,
    ),
    [
      "ServerControl",
      { protocolVersion: 1, type: "disconnect", reason: "snapshot_required" },
      decodeSceneServerControl,
    ],
    ["TicketRequest", { ...scope, tenantId: "x\uFEFF" }, decodeConnectionTicketRequest],
    ["TicketResponse", { ...ticket, ticket: "a".repeat(4097) }, decodeConnectionTicket],
    ["TicketResponse", { ...ticket, expiresInMs: -1 }, decodeConnectionTicket],
    ["Compatibility", { projectionVersion: 1, clientVersion: 1 }, decodeSceneCompatibility],
    ["Compatibility", { projectionVersion: 2, extra: true }, decodeSceneCompatibility],
  ] as const;
  for (const [definition, value, decode] of invalid) {
    expect(accepts(definition, value)).toBe(false);
    expect(() => decode(value)).toThrow(ContractDecodeError);
  }
});
