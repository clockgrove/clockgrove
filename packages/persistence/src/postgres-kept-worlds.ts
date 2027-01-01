import type {
  EnteredWorld,
  EntryRefusal,
  HeldPerception,
  KeptWorldStore,
  OverseenWorld,
  PackBirth,
  ProvisionedWorld,
  RuntimeAuthorizationContext,
  RuntimeAuthorizationScope,
  RuntimeMetrics,
  StoredPackBirth,
  WorldEntry,
  WorldInvitationOptions,
  WorldInvitationResult,
  WorldStart,
  WorldStartRule,
} from "@clockgrove/application";
import {
  AuthorizationRefusedError,
  BIRTH_VERSION,
  clockRunsOnItsOwn,
  EpisodeRefusedError,
  encodeCanonicalNode,
  episodeRefusal,
  JOURNAL_EVENT_REGISTRY,
  PackVersionConflictError,
  ProvisioningCaseConflictError,
  recordMetric,
  verifyCognitiveEvents,
  WORLD_GENESIS_CREATED,
  WORLD_SEED_COMMAND_APPLIED,
  WorldStartRefusedError,
} from "@clockgrove/application";
import { decodeCanonicalNode, decodeOpaqueId } from "@clockgrove/contracts";
import {
  type CallerTarget,
  type CheckedCaller,
  decodeEntryPlay,
  entryPlaySql,
} from "./authority-readers.js";
import { encodeRequest, mapDatabaseError } from "./postgres-journal.js";
import { decodePackContent, holdContent } from "./postgres-pack-content.js";
import type { PostgreSqlClient } from "./postgres-transaction.js";
import { withClientStatement, withClientTransaction } from "./postgres-transaction.js";
import { compareIds } from "./postgres-visitors.js";
import { clockPolicyOf } from "./postgres-world-command.js";
import { readProvisionedWorld, storedBirth, townBirthSql } from "./postgres-world-provisioning.js";
import type { R2ObjectEraser } from "./r2-bucket.js";
import { sha256Hex } from "./r2-bucket.js";
import { currentTrace } from "./trace-context.js";

type EntryPlay = {
  issuer: string;
  subject: string;
  target: CallerTarget;
  install: (caller: CheckedCaller) => void;
};

type Decision = EnteredWorld | OverseenWorld | { worldId: null; as: EntryRefusal };
type EntryRow = Decision & { issued?: string; town_clock?: Record<string, unknown> };

function playValues(play?: EntryPlay) {
  return play
    ? [play.issuer, play.subject, play.target.scope.tenantId, play.target.play!.commandId]
    : [];
}

/**
 * The worlds people keep (issue 2164). Each birth uses one transaction. Ordinary births take a
 * fixed number of statements. Openings also project their actor journals in stream order.
 */
export class PostgreSqlKeptWorldStore implements KeptWorldStore {
  constructor(
    private readonly client: PostgreSqlClient,
    private readonly metrics?: RuntimeMetrics,
  ) {}

  /** Locate only the issuing town or an open destination, including ended invitations. */
  async entryHome(tenants: string[], way: { invitation: string } | { worldId: string }) {
    const { rows } = await this.client.query(
      'SELECT tenant_id AS "tenantId", town AS "worldId" FROM clockgrove.entry_home($1,$2,$3)',
      "invitation" in way
        ? [tenants, null, await digest(way.invitation)]
        : [tenants, way.worldId, null],
    );
    return rows.length === 1 ? (rows[0] as { tenantId: string; worldId: string }) : undefined;
  }

  // A restart wraps birth in the same transaction as surrender. Report only
  // after that transaction commits, and never on a repeated case or confirmation.
  private async birthTransaction<T>(
    authorization: RuntimeAuthorizationContext,
    operation: (start: KeptWorldStore["start"]) => Promise<T>,
  ): Promise<T> {
    let town: string | undefined;
    const result = await withClientTransaction(this.client, { authorization }, () =>
      operation((input) =>
        this.birth(input, true, (id) => {
          town = id;
        }),
      ),
    );
    this.reportBirth(authorization, town);
    return result;
  }

  private reportBirth(authorization: RuntimeAuthorizationContext, town: string | undefined) {
    if (town)
      recordMetric(this.metrics, {
        name: "private_worlds_started",
        tenantId: authorization.tenantId,
        worldId: town,
        label: "started",
        value: 1,
      });
  }

  async start(input: WorldStart): Promise<ProvisionedWorld> {
    return this.birth(input, false, (town) => this.reportBirth(input.authorization, town));
  }

  async startAndEnter(
    input: WorldStart,
    town: RuntimeAuthorizationScope,
    invitation: string,
    capacity: number | undefined,
    needsPack: boolean,
    play?: EntryPlay,
  ) {
    const join = {
      starter: JSON.stringify({ ...town, digest: await digest(invitation), capacity }),
      needsPack,
      play,
      row: undefined as EntryRow | undefined,
    };
    let created = false;
    const world = await this.birth(
      input,
      false,
      (id) => {
        created = true;
        this.reportBirth(input.authorization, id);
      },
      join,
    );
    const clock = join.row?.town_clock;
    const policy = input.clock.time !== "play" && clock ? clockPolicyOf(clock) : undefined;
    const follow = input.clock.time !== "play" && (!policy || clockRunsOnItsOwn(policy));
    const entered = await this.decision(join.row, play);
    if (!entered || typeof entered === "string") throw new WorldStartRefusedError("WORLD_LEFT");
    if (entered.as === "oversee") throw new Error("a started world did not let its keeper in");
    const issued = invitationResult(join.row?.issued ?? "refused");
    return {
      world,
      created,
      entered,
      follow,
      policy,
      invitation: typeof issued === "string" ? undefined : { invitation, ...issued },
    };
  }

  /** The old world stays playable if any part of the new birth fails. */
  change(
    authorization: RuntimeAuthorizationContext,
    town: string,
    change: { operation: "restart" | "give-up"; privateWorldId: string; confirmation?: string },
    restart: (
      caseId: string,
      entry: WorldEntry,
      time: "own" | "play",
      hash: string,
      store: Pick<KeptWorldStore, "start">,
    ) => Promise<ProvisionedWorld>,
  ) {
    return this.birthTransaction(authorization, async (start) => {
      const { rows } = await this.client.query(
        "SELECT clockgrove.change_kept_world($1,$2,$3,$4,$5) AS answer",
        [
          authorization.tenantId,
          town,
          change.privateWorldId,
          change.operation,
          change.confirmation ?? null,
        ],
      );
      const { answer } = rows[0] as {
        answer:
          | null
          | { status: "confirm"; confirmation: string }
          | { status: "waiting" | "agreed" | "given-up" }
          | { status: "restarted"; caseId: string }
          | { status: "restart"; caseId: string; entry: WorldEntry; clock: unknown; hash: string };
      };
      if (!answer) return { status: "refused" } as const;
      if (answer.status === "restarted")
        return readProvisionedWorld(this.client, authorization.tenantId, answer.caseId);
      if (answer.status !== "restart") return answer;
      const clock = decodeCanonicalNode(answer.clock) as { time?: "play" | "own" };
      return restart(answer.caseId, answer.entry, clock.time ?? "own", answer.hash, {
        start,
      });
    });
  }

  private async birth(
    request: WorldStart,
    inTransaction: boolean,
    openedTown: (town: string) => void,
    join?: {
      starter: string;
      needsPack: boolean;
      play: EntryPlay | undefined;
      row: EntryRow | undefined;
    },
  ): Promise<ProvisionedWorld> {
    const { authorization, caseId } = request;
    const { tenantId } = authorization;
    const traceId = currentTrace()?.traceId;
    const start =
      "SELECT clockgrove.start_private_world($1,$2,$3,$4,$5) AS answer" +
      (traceId === undefined ? "" : " FROM set_config('app.trace_id',$6,true)");
    const extra = traceId === undefined ? 6 : 7;
    const sql = join
      ? `WITH born AS MATERIALIZED (${start}), entered AS MATERIALIZED (
        SELECT born.answer,e.* FROM born LEFT JOIN LATERAL clockgrove.private_entry($1,
          CASE born.answer->>'status' WHEN 'created' THEN $2->>'worldId'
            WHEN 'started' THEN born.answer#>>'{world,worldId}' END,NULL,$${extra}::jsonb || jsonb_build_object('created',born.answer->>'status'='created')) e ON true)
      ${join.play ? entryPlaySql(extra + 1) : "SELECT * FROM entered"}`
      : start;
    const auth = birthAuthority(authorization);
    let input = request;
    const deal = request.from && request.deal;
    const values = (options: { takeDeal?: true; nextDeal?: string }, store = false) => [
      auth,
      birthSeed(input, options),
      options.takeDeal ? null : input.journal.commandBytes,
      options.takeDeal ? null : encodeRequest(input.journal),
      store ? sharedPack(input.pack) : null,
      ...(traceId === undefined ? [] : [traceId]),
      ...(join ? [join.starter, ...playValues(join.play)] : []),
    ];
    const read = (row: unknown) => (row as { answer: BirthAnswer }).answer;
    const next = deal
      ? (row: unknown) => {
          const held = read(row);
          if (held.status !== "deal") return undefined;
          const dealt = deal(held.cursor);
          input = dealt.start;
          return values({ nextDeal: dealt.next }, held.needsPack);
        }
      : undefined;
    const send = async (args: readonly unknown[]) => {
      if (!inTransaction) return withClientStatement(this.client, sql, args, next);
      const first = await this.client.query(sql, args);
      const more = next?.(first.rows[0]);
      return more ? this.client.query(sql, more) : first;
    };
    let answer: BirthAnswer;
    try {
      const args = values(deal ? { takeDeal: true } : {}, !deal && join?.needsPack);
      let row = (await send(args)).rows[0];
      answer = read(row);
      if (answer.status === "pack") {
        args[4] = sharedPack(input.pack);
        row = (await send(args)).rows[0];
        answer = read(row);
      }
      if (join) join.row = row as EntryRow;
    } catch (error) {
      if ((error as { code?: string })?.code === "CG349")
        throw new AuthorizationRefusedError(
          "Only someone who may act in the shared world may start a world from it.",
        );
      throw mapDatabaseError(error, input.journal);
    }
    if (answer.status === "pack-conflict") {
      const artifact = input.pack.genesis.artifact;
      throw new PackVersionConflictError(
        artifact.packId,
        artifact.version,
        answer.installed ?? "",
        artifact.contentHash,
      );
    }
    if (answer.status === "conflict") throw new ProvisioningCaseConflictError(tenantId, caseId);
    if (answer.status === "limit")
      throw new WorldStartRefusedError("WORLD_LIMIT_REACHED", answer.worlds);
    if (answer.status === "unknown") throw new AuthorizationRefusedError("Unknown world.");
    if (answer.status === "no-rule") throw new WorldStartRefusedError("WORLD_START_RULE_UNSET");
    if (answer.status === "started") {
      if (answer.world.lifecycleStatus !== "ready")
        throw new TypeError(`provisioning case ${caseId} is ready but its world is not`);
      return answer.world;
    }
    if (answer.status !== "created") throw new Error("unexpected birth result");
    if (input.from) openedTown(input.from.townWorldId);
    const { packId, version, contentHash } = input.pack.genesis.artifact;
    return {
      tenantId,
      caseId,
      ...input.world,
      installationId: input.installationId,
      packId,
      packVersion: version,
      contentHash,
      lifecycleStatus: "ready",
    };
  }

  async configure(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    rule: WorldStartRule,
  ): Promise<void> {
    try {
      await withClientTransaction(this.client, { authorization }, () =>
        this.client.query("SELECT clockgrove.configure_world_starts($1, $2, $3, $4, $5, $6)", [
          authorization.tenantId,
          worldId,
          rule.worldsPerPerson,
          rule.guestIdleDays ?? null,
          rule.personIdleDays ?? null,
          rule.guestLimit ?? null,
        ]),
      );
    } catch (error) {
      if ((error as { code?: unknown }).code === "42501")
        throw new AuthorizationRefusedError(
          "Only an owner of the shared world may set its world rule.",
        );
      throw error;
    }
  }

  async readTown(
    authorization: RuntimeAuthorizationContext,
    town: { readonly worldId: string; readonly timelineId: string },
  ) {
    const { tenantId } = authorization;
    const { rows } = await withClientTransaction(this.client, { authorization }, () =>
      this.client.query(`SELECT ${townBirthSql("$1", "$2", "$3")} AS inputs`, [
        tenantId,
        town.worldId,
        town.timelineId,
      ]),
    );
    return this.townInputs((rows[0] as { inputs: unknown }).inputs, { tenantId, ...town });
  }

  townInputs(inputs: unknown, town: { tenantId: string; worldId: string; timelineId: string }) {
    const {
      state,
      artifact: pack,
      resources,
      journal,
      shared,
    } = inputs as {
      state: Record<string, unknown>;
      artifact: Record<string, string> & {
        authoring_declarations?: StoredPackBirth["authoringDeclarations"];
      };
      shared: boolean;
      resources: unknown[];
      journal: { event_type: string; correlation_id: string; payload: unknown }[];
    };
    const genesis = journal?.find(({ event_type }) => event_type === WORLD_GENESIS_CREATED);
    if (!pack || !genesis) throw new TypeError("the world's stored birth is not readable");
    const { resources: decoded } = holdContent(
      pack.content_hash!,
      decodePackContent(resources, pack.authoring_declarations?.facts),
    );
    const birth = storedBirth(state, decoded);
    return {
      birth,
      artifact: {
        packId: pack.pack_id!,
        version: pack.pack_version!,
        contentHash: pack.content_hash!,
        engineCompatibility: pack.engine_compatibility!,
        resourceManifestHash: pack.resource_manifest_hash!,
        assetManifestHash: pack.asset_manifest_hash!,
        migrationSetHash: pack.migration_set_hash!,
        buildToolVersion: pack.build_tool_version!,
      },
      resources: decoded
        .map(({ content, ...resource }) => ({
          ...resource,
          bytes: content.slice(),
        }))
        .sort(
          (a, b) => compareIds(a.kind, b.kind) || compareIds(a.id, b.id) || a.version - b.version,
        ),
      ...(pack.authoring_declarations && {
        authoringDeclarations: pack.authoring_declarations,
      }),
      timeline: town,
      shared,
      genesisCommandId: genesis.correlation_id,
      created: genesis.payload as StoredPackBirth["created"],
      seeded: journal
        .filter(({ event_type }) => event_type === WORLD_SEED_COMMAND_APPLIED)
        .map(({ payload }) => payload as StoredPackBirth["seeded"][number]),
    } as StoredPackBirth & { shared: boolean };
  }

  async enter(
    authorization: RuntimeAuthorizationContext,
    way: { readonly invitation: string } | { readonly worldId: string },
  ): Promise<EnteredWorld | OverseenWorld | undefined> {
    const result = await this.entryDecision(authorization, way);
    return typeof result === "string" ? undefined : result;
  }

  /** A refusal says why only of the invitation presented or of this principal's own stay. */
  async entryDecision(
    authorization: RuntimeAuthorizationContext,
    way: { readonly invitation: string } | { readonly worldId: string },
    play?: EntryPlay,
  ): Promise<EnteredWorld | OverseenWorld | EntryRefusal | undefined> {
    const words = "invitation" in way ? await digest(way.invitation) : null;
    const { rows } = await withClientStatement(
      this.client,
      `WITH entered AS MATERIALIZED (SELECT e.* FROM set_config('app.trace_id',$1::jsonb->>'traceId',true),
       clockgrove.private_entry($1,$2,$3,NULL) e)
       ${play ? entryPlaySql(4) : "SELECT * FROM entered"}`,
      [
        birthAuthority(authorization),
        "worldId" in way ? way.worldId : null,
        words,
        ...playValues(play),
      ],
    );
    return this.decision(rows[0] as EntryRow | undefined, play);
  }

  private async decision(row: EntryRow | undefined, play?: EntryPlay) {
    if (!row) return undefined;
    if (row.worldId === null) return row.as ?? undefined;
    const { worldId, timelineId, spaceId, as, entry } = row;
    if (play && as !== "oversee") {
      const scope = {
        ...play.target.scope,
        worldId,
        timelineId,
        spaceId,
      } as RuntimeAuthorizationScope;
      const caller = await decodeEntryPlay(this.client, row, { ...play.target, scope });
      if (caller) play.install(caller);
    }
    return { worldId, timelineId, spaceId, as, entry } as EnteredWorld | OverseenWorld;
  }

  async invite(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    kind: EnteredWorld["as"],
    invitation: string | null,
    options: WorldInvitationOptions = {},
  ): Promise<WorldInvitationResult> {
    const words = invitation === null ? null : await digest(invitation);
    const { rows } = await withClientTransaction(this.client, { authorization }, () =>
      this.client.query("SELECT clockgrove.invite_to_world($1,$2,$3,$4,$5,$6,$7,$8) AS answer", [
        authorization.tenantId,
        worldId,
        kind,
        words,
        options.singleUse ?? false,
        options.personId ?? null,
        options.starting ?? false,
        options.capacity ?? null,
      ]),
    );
    const { answer } = rows[0] as { answer: string };
    return invitationResult(answer);
  }

  /**
   * Whether a private world's clock may rest until someone comes: not while a member who is away waits
   * to be told of any of the kinds of `news`. Null for a town, which never rests.
   */
  async unattended(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    news: readonly string[],
  ): Promise<boolean | null> {
    const { rows } = await withClientTransaction(this.client, { authorization }, () =>
      this.client.query(
        `SELECT CASE WHEN alone THEN NOT clockgrove.world_awaits_news($1, $2, $3) ELSE alone END AS unattended
           FROM clockgrove.world_unattended($1, $2) AS alone`,
        [authorization.tenantId, worldId, news],
      ),
    );
    return (rows[0] as { unattended: boolean | null }).unattended;
  }

  async markCopyRead(
    authorization: RuntimeAuthorizationContext,
    { worldId, timelineId, spaceId }: Omit<RuntimeAuthorizationScope, "tenantId">,
  ): Promise<void> {
    await withClientTransaction(this.client, { authorization }, () =>
      this.client.query("SELECT clockgrove.mark_copy_read($1,$2,$3,$4)", [
        authorization.tenantId,
        worldId,
        timelineId,
        spaceId,
      ]),
    );
  }

  async markPlayed(
    authorization: RuntimeAuthorizationContext,
    worldId: string,
    waiting: boolean | null,
  ): Promise<boolean> {
    const { rows } = await withClientTransaction(this.client, { authorization }, () =>
      this.client.query("SELECT clockgrove.mark_world_played($1, $2, $3) AS marked", [
        authorization.tenantId,
        worldId,
        waiting,
      ]),
    );
    return (rows[0] as { marked: boolean }).marked;
  }
}

type BirthAnswer =
  | { status: "started"; world: ProvisionedWorld }
  | { status: "created" | "conflict" | "no-rule" | "unknown" | "pack" }
  | { status: "limit"; worlds: string[] }
  | { status: "pack-conflict"; installed: string | null }
  | { status: "deal"; cursor: string | null; needsPack: boolean };

function birthAuthority(auth: RuntimeAuthorizationContext) {
  const { tenantId, principalId, privacyCeiling, callerKind, correlationId } = auth;
  const ownerCeiling = {
    ...privacyCeiling,
    allowedCategories: [...new Set([...privacyCeiling.allowedCategories, "private_cognition"])],
  };
  return JSON.stringify({
    tenantId,
    principalId,
    privacyCeiling,
    ownerCeiling,
    callerKind,
    correlationId,
    authenticationMethod: auth.authentication?.method,
    traceId: currentTrace()?.traceId,
  });
}

function birthSeed(input: WorldStart, deal: { takeDeal?: true; nextDeal?: string }) {
  const {
    pack,
    opening,
    world,
    caseId,
    keeper,
    requestHash,
    from,
    partitions,
    live,
    installationId,
    header,
    birthKey,
    dealStreams,
  } = input;
  const { artifact, seedCommands } = pack.genesis;
  const { stateSchemaVersion, simulationEpoch } = pack.shared.birth;
  if (deal.takeDeal)
    return JSON.stringify({
      ...world,
      caseId,
      keeper,
      requestHash,
      from,
      artifact,
      birthVersion: BIRTH_VERSION,
      ...deal,
    });
  if (opening) {
    decodeOpaqueId(`system:world:${world.worldId}`, "PrincipalId");
    verifyCognitiveEvents(opening.drafts, JOURNAL_EVENT_REGISTRY);
    // At birth an episode can cite only earlier perceptions in this opening.
    const held = new Map<string, HeldPerception>();
    for (const draft of opening.drafts) {
      if (draft.type === "PerceptionRecorded" && draft.schemaVersion === 2)
        held.set(draft.eventId, draft);
      if (draft.type === "EpisodeRecorded") {
        const refusal = episodeRefusal(draft.actorId, draft.payload, held);
        if (refusal !== undefined) throw new EpisodeRefusedError(refusal);
      }
    }
  }
  return JSON.stringify(
    {
      ...world,
      caseId,
      keeper,
      requestHash,
      from,
      partitions,
      places: live,
      installationId,
      header,
      birthKey,
      dealStreams,
      opening,
      artifact,
      commands: seedCommands.length,
      birthVersion: BIRTH_VERSION,
      stateSchemaVersion,
      simulationEpoch,
      clock: encodeCanonicalNode(input.clock),
      ...deal,
    },
    (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
  );
}

function sharedPack(pack: PackBirth) {
  const { resources, authoringDeclarations } = pack.genesis;
  return JSON.stringify({
    authoringDeclarations,
    birth: pack.shared,
    graph: pack.graph,
    genesisEventId: pack.genesisEventId,
    resources: resources.map(({ bytes, ...resource }) => ({ ...resource, content: base64(bytes) })),
  });
}

/**
 * Deletes up to `limit` kept worlds nobody has played for as long as their operator's rule allows,
 * and returns how many. It takes no authorization: the database decides which.
 */
export async function expireIdleWorlds(client: PostgreSqlClient, limit: number): Promise<number> {
  const { rows } = await withClientTransaction(client, {}, () =>
    client.query("SELECT clockgrove.expire_idle_worlds($1) AS gone", [limit]),
  );
  return (rows[0] as { gone: number }).gone;
}

/**
 * Deletes from the bucket up to `limit` objects that expired worlds stored and no artifact names any
 * more, and returns how many. Unlike an artifact's other bucket calls, each deletion runs inside its
 * own transaction, which holds the object's key against a new reference to the same bytes.
 */
export async function deleteExpiredObjects(
  client: PostgreSqlClient,
  eraser: R2ObjectEraser | undefined,
  limit: number,
  reportFailures?: (failed: number) => void,
): Promise<number> {
  const { rows } = await client.query("SELECT statement_timestamp()::text AS cutoff");
  const { cutoff } = rows[0] as { cutoff: string };
  let deleted = 0;
  let failed = 0;
  for (let taken = 0; taken < limit; taken += 1) {
    const outcome = await withClientTransaction(client, {}, async () => {
      const page = await client.query(
        "SELECT storage_key, tenant_id, removal_id FROM clockgrove.take_expired_object($1)",
        [cutoff],
      );
      const [row] = page.rows as {
        storage_key: string | null;
        tenant_id: string;
        removal_id: string;
      }[];
      if (!row) return "empty";
      if (row.storage_key === null) return "shared";
      if (!eraser) return "failed";
      try {
        await eraser.delete(row.storage_key);
      } catch {
        return "failed";
      }
      await client.query("SELECT clockgrove.expired_object_deleted($1, $2)", [
        row.tenant_id,
        row.removal_id,
      ]);
      return "deleted";
    });
    if (outcome === "empty") break;
    if (outcome === "deleted") deleted += 1;
    if (outcome === "failed") failed += 1;
  }
  if (failed) reportFailures?.(failed);
  return deleted;
}

const base64 = (bytes: Uint8Array) =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");

/** An invitation is stored only as this digest of its words. */
const digest = (invitation: string) => sha256Hex(new TextEncoder().encode(invitation));

function invitationResult(answer: string): WorldInvitationResult {
  switch (answer) {
    case "withdrawn":
    case "refused":
    case "one":
    case "world-full":
    case "world-over":
      return answer;
    default:
      return { validUntil: answer };
  }
}
