import { placeReads } from "../src/guest-citations.js";

/**
 * Plays against a world behind HTTP. The play tools ask a place in the same process for its scene,
 * news and command context; over HTTP all three are parts of `/v1/runtime/visitors/state`.
 */
export async function playOverHttp(
  request: Request,
  send: (request: Request) => Promise<Response>,
): Promise<Response> {
  const read = placeReads.get(request);
  if (!read) return send(request);
  const body = (await request.json()) as Record<string, unknown>;
  const { version: _v, tenantId: _t, worldId: _w, timelineId: _l, spaceId: _s, ...asked } = body;
  const news = read === "perceptions";
  const response = await send(
    new Request(new URL("/v1/runtime/visitors/state", request.url), {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify({
        ...body,
        ...(!news && { remember: false }),
        ...(news && !Object.keys(asked).length && { consume: true }),
      }),
    }),
  );
  if (!response.ok) return response;
  const { command, news: items, ...scene } = (await response.json()) as Record<string, unknown>;
  if (read === "commandContext") return Response.json(command);
  if (read === "sceneView") return Response.json(scene);
  // The state read claims the opening with the scene, the play tools with the news.
  return Response.json({
    ...(items as object),
    ...(scene.opening !== undefined && { opening: scene.opening }),
  });
}
