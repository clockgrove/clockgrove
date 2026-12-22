import { EventsError } from "@modelcontextprotocol/server/ext/events";
import type { readVisitorPage } from "./guest-perceptions.js";

export async function readVisitorEvents(
  fetcher: (request: Request) => Promise<Response>,
  credential: string,
  scope: Record<string, string>,
  name: string,
  cursor: string | null,
  maxEvents: number,
): ReturnType<typeof readVisitorPage> {
  const response = await fetcher(
    new Request("https://world-mcp.internal/v1/runtime/visitors/events", {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ scope: { version: 1, ...scope }, name, cursor, maxEvents }),
    }),
  );
  if (!response.ok)
    throw new EventsError(
      response.status === 429 ? "resourceExhausted" : "forbidden",
      "Visitor unavailable",
    );
  return response.json() as ReturnType<typeof readVisitorPage>;
}
