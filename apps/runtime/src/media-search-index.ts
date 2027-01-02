import type { MediaRankPage, MediaRankRequest } from "@clockgrove/application";
import { record, string } from "@clockgrove/contracts";
import { type MediaSearchItem, mediaSearchBatch } from "@clockgrove/persistence";
import type { MediaGonePorts } from "./media-gone.js";

export interface SearchIndexSettings {
  readonly MEDIA_SEARCH?: string;
  readonly MEDIA_SEARCH_KEY?: string;
}

// One dedicated default collection per town, which holds its private worlds' things too, each filed
// under its own world. Neither the address nor the key comes from a guest.
export function mediaSearchIndex(env: SearchIndexSettings) {
  if (!env.MEDIA_SEARCH || !env.MEDIA_SEARCH_KEY) return;
  const settings = record(JSON.parse(env.MEDIA_SEARCH), "mediaSearch");
  const url = new URL(string(settings.url, "url"));
  if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1"))
    throw new Error("Invalid search origin");
  const tenant = string(settings.tenantId, "tenantId");
  const world = string(settings.worldId, "worldId");
  const key = env.MEDIA_SEARCH_KEY;
  async function call(operation: string, body: object) {
    // Decision: cap each wait at five seconds so even a full sweep fits between five-minute ticks.
    const response = await fetch(new URL(`/v1/collections/default/${operation}`, url).href, {
      method: "POST",
      // Workers support manual redirects. Reject every 3xx below without forwarding the key.
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
        "groveindex-version": "1.0.0",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok || !response.headers.get("groveindex-version")?.startsWith("1."))
      throw new Error("Media search unavailable");
    return record(await response.json(), "index");
  }

  const filedUnder = (home: string) => (home === world ? "" : `${home}/`);
  const roomsOf = ({ home, rooms }: MediaSearchItem) =>
    ["world", ...rooms.map((room) => `room:${room}`)].map(
      (name) => filedUnder(home ?? world) + name,
    );

  async function rank(asked: string, request: MediaRankRequest): Promise<MediaRankPage> {
    const { words, filter, limit, cursor } = request;
    const prefix = filedUnder(asked);
    const term =
      "ids" in filter
        ? { field: "thing", op: "in", value: filter.ids }
        : // GroveIndex strings fields support one membership term. Multiple rooms mean world scope.
          {
            field: "room",
            op: "has",
            value: `${prefix}${filter.rooms.length === 1 ? `room:${filter.rooms[0]}` : "world"}`,
          };
    const page = await call("find", { words, filter: [term], limit, cursor });
    if (!Array.isArray(page.hits) || page.hits.length > limit)
      throw new Error("Invalid search page");
    return {
      hits: page.hits.map((hit: unknown) => {
        const row = record(hit, "hit");
        const objectId = string(row.id, "id");
        if (row.media !== "transcript" || !row.anchor) return { objectId };
        const { startS, endS } = record(row.anchor, "anchor");
        if (typeof startS !== "number" || typeof endS !== "number") return { objectId };
        return {
          objectId,
          time: { startMs: Math.round(startS * 1000), endMs: Math.round(endS * 1000) },
        };
      }),
      ...(page.nextCursor !== undefined && { nextCursor: string(page.nextCursor, "cursor") }),
    };
  }

  async function reconcile(sql: MediaGonePorts["sql"]) {
    const batch = mediaSearchBatch(tenant, world);
    // Same per-pass work bound as the world's withdrawal queue.
    const due = await sql((client) => batch.due(client, 20));
    if (!due.length) return;
    const ids = due.map((row) => row.thing);
    const held = await call("held-documents", { ids });
    const present = idSet(held.ids, ids);
    const queued = idSet(held.queued, ids);
    const retired = due.filter((row) => row.words === null && !queued.has(row.thing));
    // Read before our own removals. A restore report persists after recovery and lists
    // only a sample of lost saves, so compare its generation with each known publication.
    const status = await call("status", {});
    const copy = status.copy === undefined ? undefined : record(status.copy, "copy");
    const restore =
      copy?.restored === undefined ? null : string(record(copy.restored, "restore").id, "id");
    const removal = status.removal === undefined ? undefined : record(status.removal, "removal");
    const healthy =
      status.damaged === undefined &&
      copy?.writer !== false &&
      (status.backup === undefined || record(status.backup, "backup").restoring === undefined);
    const complete = healthy && removal?.complete === true;
    const canConfirmLoss =
      healthy &&
      status.recordedEmbedder != null &&
      (complete || typeof removal?.since === "string");
    const remove = retired.filter((row) => present.has(row.thing)).map((row) => row.thing);
    if (remove.length) await call("remove", { ids: remove });

    async function compare(row: MediaSearchItem) {
      const checked = (result: Parameters<typeof batch.checked>[2]) =>
        sql((client) => batch.checked(client, row, result, restore));
      const id = row.thing;
      if (queued.has(id)) await checked("pending");
      else if (row.words === null)
        await checked(complete && !present.has(id) ? "removed" : "removing");
      else if (!present.has(id)) {
        if (row.published && row.restore === restore && canConfirmLoss) await checked("missing");
        else {
          const answer = await call("put", {
            documents: [documentFor(row, row.words, roomsOf(row))],
          });
          const written = Array.isArray(answer.writtenIds) && answer.writtenIds.includes(id);
          await checked(written ? "held" : "pending");
        }
      } else if (row.moved) {
        const answer = await call("patch", {
          ids: [id],
          fields: { room: roomsOf(row) },
        });
        await checked(answer.patched === 1 ? "held" : "pending");
      } else await checked("held");
    }
    // A single permanently refused document must not starve the rest of its batch.
    const failures: unknown[] = [];
    for (const row of due) {
      try {
        await compare(row);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length)
      throw new AggregateError(failures, "Media comparison incomplete", { cause: failures[0] });
  }
  return {
    tenant,
    world,
    rankIn: (asked: string) => (request: MediaRankRequest) => rank(asked, request),
    reconcile,
  };
}

function idSet(value: unknown, asked: string[]) {
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string" && asked.includes(id)))
    throw new Error("Invalid index comparison");
  return new Set<string>(value);
}

function documentFor(row: MediaSearchItem, markdown: string, room: readonly string[]) {
  const base = { id: row.thing, fields: { thing: row.thing, room } };
  if (row.kind === "photo") return { ...base, markdown };
  if (!row.times?.length) throw new Error("Missing speech times");
  let offset = 0;
  const anchors = row.times.map(([, start, end], i) => ({
    id: `cue${i}`,
    startS: start / 1000,
    endS: end / 1000,
  }));
  const segments = row.times.map(([end], i) => {
    const start = offset;
    offset = end;
    return { start, end, anchors: [`cue${i}`] };
  });
  return {
    ...base,
    document: {
      markdown,
      metadata: { mediaType: "audio/mp4" },
      anchors,
      segments,
      assets: [],
      warnings: [],
      producer: {
        name: "clockgrove",
        version: "1",
        converter: "player-media",
        leavesMachine: false,
      },
    },
  };
}
