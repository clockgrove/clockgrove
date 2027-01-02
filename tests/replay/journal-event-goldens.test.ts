import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { computePayloadHash } from "../../packages/application/src/index.js";
import { decodeEventBytes } from "../../packages/contracts/src/index.js";

const directory = new URL(
  "../../packages/contracts/test/fixtures/journal-events/",
  import.meta.url,
);

describe("hash-correct journal event goldens", () => {
  it("event-v2.json carries the hash of its payload", async () => {
    const event = decodeEventBytes(await readFile(new URL("event-v2.json", directory)));
    expect(event.eventId).toBe("event-weather-2");
    expect(event.streamSequence).toBe(8n);
    expect(event.payloadHash).toBe(computePayloadHash(event.payload));
  });
});
