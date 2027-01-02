import { AuthorizationRefusedError, JournalRevisionConflictError } from "@clockgrove/application";
import { decodeObservationRequest } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { VisitorQuestion } from "@clockgrove/persistence";
import { OBSERVE_GRANT } from "../inspector.js";
import { visitorQuestion } from "../play-caller.js";
import { deletionReads, deletionReceipt } from "../player-history.js";
import type { RuntimeScope } from "../types.js";
import { isWorldWatcher, WorldOwnerUnavailableError } from "../world-commands.js";
import type { GrantRight, RouteServer } from "./group.js";
import { jsonResponse, type RequestNote, readBoundedJson, readMetadata } from "./requests.js";

/** The reads `worldCommands` serves a visitor. Each group's file adds the ones it asks for. */
// biome-ignore lint/suspicious/noEmptyInterface: each group's file adds its reads
export interface VisitorReads {}

interface VisitorRead<Name extends keyof VisitorReads, Query> {
  readonly name: Name;
  /** The request carries its scope in a field of its own; without it, the body is the scope. */
  readonly scopeApart?: true;
  /** Takes a query out of a body that is otherwise the scope. */
  readonly texts?: (query: Query) => readonly string[];
  readonly split?: (body: unknown) => { readonly scope: unknown; readonly query: Query };
  /** Asks for the read; an answer that isn't `ok` is the world's refusal. */
  readonly ask: (
    read: NonNullable<VisitorReads[Name]>,
    scope: RuntimeScope,
    context: TrustedContext,
    query: Query,
    conversationReader: () => Promise<TrustedContext>,
  ) => Promise<{ readonly answer: unknown; readonly ok: boolean }>;
}

/** Only routes explicitly open to watchers may fall back to the observation grant. */
export function authorizeVisitor(
  server: RouteServer,
  identified: Parameters<RouteServer["authenticator"]["authorize"]>[0],
  metadata: ReturnType<typeof readMetadata>,
  right: GrantRight,
) {
  return server.authenticator
    .authorize(identified, metadata, right.grant, right.access)
    .catch(async (error: unknown) => {
      if (!right.watchers || !(error instanceof AuthorizationRefusedError)) throw error;
      const observer = await server.authenticator.authorize(identified, metadata, OBSERVE_GRANT);
      if (!isWorldWatcher(observer)) throw error;
      return observer;
    });
}

const READ_ATTEMPTS = 3;

/** Answers what a visitor reads of the world they are in. */
export async function visitorRead<Name extends keyof VisitorReads, Query = undefined>(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
  { name, scopeApart, split, texts, ask }: VisitorRead<Name, Query>,
): Promise<Response> {
  const serve = () =>
    scopedRead<Query>(server, request, note, right, {
      scopeApart,
      split,
      texts,
      ask: async (scope, context, query, conversationReader) => {
        const read = requiredRead(server, name);
        for (let attempt = 1; ; attempt++)
          try {
            return await ask(read, scope, context, query, conversationReader);
          } catch (error) {
            // A rule can change the world while a read judges what the visitor may do in it.
            if (
              attempt === READ_ATTEMPTS ||
              !(error instanceof JournalRevisionConflictError && error.kind === "partition")
            )
              throw error;
          }
      },
    });
  if (
    name === "visitorMap" ||
    name === "visitorGames" ||
    name === "visitorPlot" ||
    name === "visitorHint"
  )
    return visitorQuestion.run(new VisitorQuestion(name), serve);
  return serve();
}

export function requiredRead<Name extends keyof VisitorReads>(server: RouteServer, name: Name) {
  const read = server.bindings.worldCommands?.[name];
  if (!read) throw new WorldOwnerUnavailableError();
  return read;
}

export async function scopedRead<Query>(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
  {
    scopeApart,
    split,
    texts,
    ask,
    commandOnly,
    remember,
  }: {
    scopeApart?: true | undefined;
    split?: ((body: unknown) => { scope: unknown; query: Query }) | undefined;
    texts?: ((query: Query) => readonly string[]) | undefined;
    commandOnly?: (query: Query) => boolean;
    remember?: (query: Query) => boolean;
    ask: (
      scope: RuntimeScope,
      context: TrustedContext,
      query: Query,
      conversationReader: () => Promise<TrustedContext>,
    ) => Promise<{ answer: unknown; ok: boolean }>;
  },
): Promise<Response> {
  try {
    let input!: { readonly scope: unknown };
    const identified = await server.authenticator.identifyWith(request, async () => {
      input = (await readBoundedJson(request)) as typeof input;
      return scopeApart ? input?.scope : input;
    });
    const { scope: body, query } = split?.(input) ?? {
      scope: scopeApart ? input.scope : input,
      query: input as Query,
    };
    const { version: _version, ...scope } = decodeObservationRequest(body);
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...scope, ...metadata };
    const authorized = await authorizeVisitor(
      server,
      identified,
      metadata,
      commandOnly?.(query) ? { grant: right.grant, access: right.access } : right,
    );
    const context = deletionReads.has(request)
      ? { ...authorized, [deletionReceipt]: true }
      : authorized;
    note.authorization = "authorized";
    if (texts) {
      const refused = await server.sensitiveText(texts(query), scope, context, note);
      if (refused) return refused;
    }
    const { answer, ok } = await ask(scope, context, query, () =>
      server.authenticator.authorize(
        identified,
        metadata,
        OBSERVE_GRANT,
        scope.timelineId.startsWith("branch:") ? "conversation" : undefined,
      ),
    );
    // Identity checks precede even media deletion. Only a request for the current revision is a look.
    if (
      ok &&
      !visitorQuestion.getStore()?.played &&
      !(deletionReceipt in context) &&
      (remember?.(query) ?? true)
    )
      await server.bindings.privateWorlds?.read?.(context);
    note.outcome = ok ? "read" : "refused";
    return jsonResponse(answer, ok ? 200 : 409);
  } catch (error) {
    return server.worldCommandFailure(note, error, true, true);
  }
}
