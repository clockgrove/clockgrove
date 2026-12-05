import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { replayJournal } from "../../packages/application/src/index.js";
import { decodeEventBytes, decodeOpaqueId } from "../../packages/contracts/src/index.js";

const fixtureDirectory = new URL("../../packages/contracts/test/fixtures/", import.meta.url);

describe("journal replay", () => {
  it("decodes the current golden and deterministically preserves WeatherChanged", async () => {
    const v2 = await readFile(new URL("event-v2.json", fixtureDirectory));
    expect(decodeEventBytes(v2)).toMatchObject({
      schemaVersion: 2,
      type: "WeatherChanged",
      policyVersions: { weather: "weather-policy@2", world: "world-policy@4" },
      payload: { from: "rain", to: "clear" },
    });

    const reader = {
      async *readEventBytes() {
        yield new Uint8Array(v2);
      },
    };
    const scope = {
      tenantId: decodeOpaqueId("tenant-a", "TenantId"),
      timelineId: decodeOpaqueId("timeline-main", "TimelineId"),
    };
    const reduce = (state: { readonly weather: string }, event: { readonly payload: unknown }) => {
      const payload = event.payload as { readonly to: string };
      return { weather: payload.to };
    };
    const first = await replayJournal(reader, scope, { weather: "unknown" }, reduce);
    const second = await replayJournal(reader, scope, { weather: "unknown" }, reduce);

    expect(first).toEqual(second);
    expect(first).toEqual({
      state: { weather: "clear" },
      eventCount: 1,
      lastJournalPosition: 30n,
      serializedState: '{"weather":"clear"}',
    });
  });

  it("refuses event bytes at envelope schema version 1", async () => {
    const v2 = JSON.parse(await readFile(new URL("event-v2.json", fixtureDirectory), "utf8"));
    expect(() => decodeEventBytes(JSON.stringify({ ...v2, schemaVersion: 1 }))).toThrow(
      "event.schemaVersion: unsupported schema version",
    );
  });

  it("rejects a reader that violates canonical ingestion order", async () => {
    const v2 = await readFile(new URL("event-v2.json", fixtureDirectory));
    const reader = {
      async *readEventBytes() {
        yield new Uint8Array(v2);
        yield new Uint8Array(v2);
      },
    };
    await expect(
      replayJournal(
        reader,
        {
          tenantId: decodeOpaqueId("tenant-a", "TenantId"),
          timelineId: decodeOpaqueId("timeline-main", "TimelineId"),
        },
        {},
        (state) => state,
      ),
    ).rejects.toThrow("non-increasing ingestion positions");
  });
});
