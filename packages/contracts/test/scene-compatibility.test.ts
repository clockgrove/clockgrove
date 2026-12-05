import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import {
  ContractDecodeError,
  decodeObserverSceneMessage,
  decodeSceneAudience,
  decodeSceneCompatibility,
  SceneCompatibilityError,
} from "../src/index.js";

it("rejects incompatible serialized protocol, projection and client versions with visible stable codes", async () => {
  const snapshot = JSON.parse(
    await readFile(
      new URL("./fixtures/realtime-projection/snapshot.golden.json", import.meta.url),
      "utf8",
    ),
  );
  const cases = JSON.parse(
    await readFile(
      new URL("./fixtures/realtime-projection/compatibility.json", import.meta.url),
      "utf8",
    ),
  );
  expect(cases).toEqual([
    { field: "protocolVersion", actual: 9, code: "unsupported_protocol_version" },
    { field: "projectionVersion", actual: 9, code: "unsupported_projection_version" },
    { field: "clientVersion", actual: 9, code: "unsupported_client_version" },
  ]);
  for (const mismatch of cases) {
    const input =
      mismatch.field === "protocolVersion"
        ? { ...snapshot, protocolVersion: mismatch.actual }
        : {
            ...snapshot,
            payload: {
              ...snapshot.payload,
              compatibility: {
                ...snapshot.payload.compatibility,
                [mismatch.field]: mismatch.actual,
              },
            },
          };
    // A newer peer also changes shape; its version must still win. JSON drops undefined fields.
    const reshaped =
      mismatch.field === "protocolVersion"
        ? [
            { ...input, lighting: "dusk" },
            { ...input, sentAt: undefined },
          ]
        : [
            {
              ...input,
              payload: {
                ...input.payload,
                lighting: "dusk",
                compatibility: { ...input.payload.compatibility, rendererVersion: 2 },
              },
            },
            { ...input, payload: { ...input.payload, feedCursor: undefined } },
          ];
    for (const variant of [input, ...reshaped])
      try {
        decodeObserverSceneMessage(JSON.parse(JSON.stringify(variant)));
        throw new Error("mismatched scene decoded successfully");
      } catch (error) {
        expect(error).toBeInstanceOf(SceneCompatibilityError);
        if (!(error instanceof SceneCompatibilityError)) throw error;
        const expected = mismatch.field === "projectionVersion" ? 2 : 1;
        expect({ code: error.code, actual: error.actual, expected: error.expected }).toEqual({
          code: mismatch.code,
          actual: 9,
          expected,
        });
        expect(error.message).toContain(`${mismatch.code}; actual=9; expected=${expected}`);
      }
  }
  expect(() =>
    decodeSceneCompatibility({ ...snapshot.payload.compatibility, providerId: "forbidden" }),
  ).toThrow(ContractDecodeError);
  // An absent version is malformed rather than newer, so it keeps the generic missing-field error.
  expect(() =>
    decodeObserverSceneMessage(
      JSON.parse(JSON.stringify({ ...snapshot, protocolVersion: undefined })),
    ),
  ).toThrow("message.protocolVersion: missing field");
  expect(() => decodeSceneCompatibility({ projectionVersion: 2 })).toThrow(
    "compatibility.clientVersion: missing field",
  );
  // Version 1 left the protocol (#727): it is refused like any other version but the current one.
  expect(() => decodeSceneCompatibility({ projectionVersion: 1, clientVersion: 1 })).toThrow(
    "unsupported_projection_version; actual=1; expected=2",
  );
});

it("refuses a patch declaring a newer projection version with its stable code, whatever else changed", async () => {
  const patch = JSON.parse(
    await readFile(
      new URL("./fixtures/realtime-projection/patch.golden.json", import.meta.url),
      "utf8",
    ),
  );
  const newer = {
    op: "set_compatibility",
    compatibility: { projectionVersion: 9, clientVersion: 1 },
  };
  for (const payload of [
    { ...patch.payload, operations: [newer] },
    { ...patch.payload, operations: [{ op: "set_lighting", lighting: "dusk" }, newer] },
    { ...patch.payload, operations: [{ ...newer, lighting: "dusk" }] },
    { ...patch.payload, operations: [newer], lighting: "dusk" },
  ])
    expect(() => decodeObserverSceneMessage({ ...patch, payload })).toThrow(
      /\.compatibility\.projectionVersion: unsupported_projection_version; actual=9; expected=2$/u,
    );
});

it("freezes a strict audience", () => {
  const audience = { kind: "observer", hash: "audience-hall-observer", spaceIds: ["hall", "den"] };
  expect(decodeSceneAudience(audience)).toEqual(audience);
  expect(() => decodeSceneAudience({ ...audience, grants: ["operator"] })).toThrow(
    ContractDecodeError,
  );
  expect(() => decodeSceneAudience({ ...audience, kind: "operator" })).toThrow(ContractDecodeError);
});
