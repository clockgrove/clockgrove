# Infrastructure and environments

[Tool pins](development.md#tools)

## Validation

`pnpm run infra:validate` needs no credentials and creates nothing. It type-checks the Zod environment schema (`infra/environment-schema.ts`), runs the infrastructure tests, installs the pinned providers temporarily, runs `tofu fmt -check` and `tofu validate` without a backend, and dry-runs every Wrangler configuration, `--world`'s (default fixture).

- Providers come from the mirror `scripts/ci/toolchain.sh opentofu-providers` fills, else from the OpenTofu registry. `tofu init -lockfile=readonly` refuses any hash not in `infra/opentofu/.terraform.lock.hcl`.
- Every Wrangler configuration enables `nodejs_compat` for the `pg` driver.
- `pnpm check` checks every manifest and scans HEAD, the index and the working tree for secret-shaped values, with no exemptions.
- Infra CLIs and the deploy print only through `maskedOutput` (`scripts/check-secrets.mjs`), masking those and the shell's secrets.

## What owns what

[`runtimeBindingManifest`](../../apps/runtime/src/cloudflare-entry.ts) is the exact deployment surface. Wrangler owns:

- three SQLite Durable Objects and nine Workflows;
- three queue consumers (`max_retries: 30`, `max_batch_timeout: 0`) and three dead-letter producers, which take a refused message at once;
- the `ARTIFACTS_BUCKET` and `ASSETS_BUCKET` R2 bindings and the `METRICS` Analytics Engine dataset (created on first write);
- crons, Worker observability and placement beside the database: `placement.region`, and `DURABLE_OBJECT_LOCATION_HINT` and `OWNER_CREATION` for [new Durable Objects](runtime.md#where-owners-run).

OpenTofu (`infra/opentofu/main.tf`) owns the queues and dead-letter queues, R2 buckets (artifacts, assets, backups; new ones made beside the database, existing ones never moved; expiry under `ephemeral/`), Hyperdrive, AI Gateway, Turnstile, an Access service token, the runtime hostname's DNS record and Worker route (no zone setting or ruleset), the Neon project, branch, database and migration role, and other roles' generated passwords.

A hosted Worker refuses plain HTTP (403 `https_required`); its `REQUEST_LIMIT` Rate Limiting binding allows `budgets.requestsPerMinute` per 60 s per verified token subject, else client IP, per Cloudflare location. Optional [`budgets.addressRequestsPerMinute`](runtime.md) sets a separate limit per client IP. Optional [`budgets.relay`](runtime.md) raises the limit for one verified issuer and subject pair.

The deploy adds the `HYPERDRIVE` binding at publication; the backups bucket stays unbound. Keep queue names, DLQ targets and `_QUEUE_NAME` values identical. Grants, pgvector and schema belong to the [database runbook](database.md#schema-ownership-and-roles).

## Environments

| Environment | Operation |
| --- | --- |
| `local`, `ci` | Local Wrangler, isolated PostgreSQL and fixture models; no cloud resources or secrets. |
| `development` | `clockgrove-clockgrove-test-world--development--*` resources; the fixture world's development deployment. |
| `staging` | `clockgrove-clockgrove-test-world--staging--*` resources; the validation deployment of release candidates. |

Clockgrove has no deployment of its own. A world (a pack, a `CLOCKGROVE_COMMIT` pin and `deploy/` inputs) deploys into its developer's accounts: `pnpm world:deploy --world <dir> --environment <name>` deploys the pin's qualified candidate, provisions the world's pack and reports where it is served; `--plan` needs no account. Commands on a world's environment take `--world <dir>`; the fixture world's are in `worlds/fixture/deploy/`.

## Deploying a world

Try the play settings in `deploy/environments/staging.json` before deployment with
`clockgrove world dev --pack . --environment staging --spend-cap 1`.
[Local play](../../packages/world-toolchain/docs/distribution.md#local-play) uses the local model key and ignores deployment credentials and infrastructure.

A world repository holds `manifest.json` (`id`, pack version), `CLOCKGROVE_COMMIT` (a qualified `main` commit) and per environment `deploy/environments/<name>.json`, `<name>.secrets.json` and `deploy/wrangler/<name>.json` (`scripts/world/repository.mjs`). Declaring an environment, `production` included, enables it; its GitHub environment's one required reviewer approves each hosted deploy. Clockgrove holds no world's credentials. Its hosted deploy calls the reusable workflow:

```yaml
uses: clockgrove/clockgrove/.github/workflows/deploy.yml@<CLOCKGROVE_COMMIT>
with: { world: ., environment: staging, candidate: <CLOCKGROVE_COMMIT>, quality_run_id: <Quality run> }
secrets: inherit
```

The pinned commit's latest Quality attempt must pass. Deployment downloads that attempt's sole unexpired `quality-evidence` artifact unless `artifact_id` selects among eligible artifacts.

The caller's workflow token cannot read Clockgrove runs. The world's `CLOCKGROVE_EVIDENCE_TOKEN` secret reads `clockgrove/clockgrove` Actions runs and artifacts for qualification (`scripts/ci/world-release.mjs`). Only qualified candidates deploy. Uploaded evidence identifies world `id`, pack version and Clockgrove commit. Credential holders can run `pnpm world:deploy` directly. To require approval, restrict cloud and state credentials to the guarded GitHub environment.

Manually dispatch **Guarded release** (`release.yml`) for the fixture with `environment`, `candidate` (fixture pin), `quality_run_id` and optional `artifact_id`. Clockgrove has no `production` deployment.

### Database upgrades

[Each baseline change adds one named upgrade file](database.md#schema-upgrades). `pnpm check` freezes those on `main`; `pnpm run db:verify` compares fresh and upgraded schemas, roles and grants.

The first deployment requires a fresh database. A database outside this baseline is refused with its schema stamp. Only staging and environments explicitly marked [disposable](#disposable-data) may replace mismatched databases.

After grants, `clockgrove_migrator` installs missing schemas, skips matches or atomically applies upgrades the database lacks, recording them in `clockgrove_release` and updating stamps. Unknown, missing or newer stamps block isolation checks, provisioning and publication.

For a routed town the deploy reads the current Worker version and its Hyperdrive id. A pending migration uses the inactive database of a pair in the same Neon project. OpenTofu creates the second database and Hyperdrive (suffix `swap`) on demand. Under the release lock a persistent upgrade prepares the inactive schema from a schema-only pg_dump archive while players can still write. It stages both pg_restore sections locally and installs the pre-data section. It then locks live writes, takes a data-only dump and loads it with the post-data section in one psql transaction before migrating the copy. The deploy logs the freeze in milliseconds through cutover or recovery. Writes wait until the migrator commits rejection triggers on the source just before Worker publication. While the migrator holds its session advisory lock, queued and late writes fail with SQLSTATE `25006`. After publication, routing and confirmation of the new Hyperdrive binding succeed the migrator commits a permanent rejection function on the retired database. Late writes then fail even after disconnect. If the runner dies between the traffic switch and that commit, a request still running on the old version can write to the retired database. If commit acknowledgement fails or the prior Worker is restored, the migrator removes the triggers through a new connection.

Before publishing either a persistent upgrade or a disposable replacement, the migrator holds a separate session advisory lock on the candidate. The new Worker can receive traffic through the existing route. Its writes fail with `25006` until routing and source retirement finish, so a successful restore discards no acknowledged candidate writes. After a confirmed restore the candidate is permanently fenced. If the runner dies or Worker restore fails, the candidate accepts writes as soon as its migrator session ends. On uncertain restore, verify the serving binding before further changes. After successful activation the migrator ends the candidate session and removes its temporary triggers. Failed cleanup leaves writes enabled and the next deploy retries cleanup.

An unchanged release reuses the serving database. The Worker version carries the matching reader connections and Hyperdrive binding. On publication or routing failure the deploy restores the captured version with Wrangler. A failed binding check also triggers this automatic restore while both databases are fenced.

If any world in the old database has `encrypted_player_journal` enabled, the migrator drops all Clockgrove schemas there after confirming the switch and before releasing candidate writes. This removes the old copy of the player keys. After a successful automatic restore, the migrator also empties the rejected candidate if it contains an erasure-enabled world. If the runner stops or loses the reply during cleanup, verify the serving binding and inspect the former database for remaining Clockgrove schemas. Keep the new version live and complete cleanup under the release lock before allowing a rollback. Never assume a slot still contains the same release after another deployment.

For manual rollback, check the target Worker's Hyperdrive binding first. Rollback on the same serving database is unchanged. Cloudflare can route directly to an older Worker, but a version pointing at an emptied database cannot serve the town. Deployment refuses to reopen or initialize that database. If already routed there, immediately select the Worker bound to the current populated database. Redeploy the earlier version against the serving database if compatible, or restore a backup. Before serving a backup, account for erasures since it was taken. An older copy may still contain deleted keys.

If deployment stops before traffic moves, the serving database accepts writes as soon as the migrator session ends, even if all cleanup attempts fail. No intervention is required. After a manual rollback to a still-populated retired database, rerun deployment with the intended version to restore writes. Under the release lock, even a deploy without schema changes removes any fence on the current Worker’s database before checking migrations. Recovery makes up to three fresh connections, each with a five-second connection and query timeout and a half-second lock timeout. If it reports a remaining fence, resolve connectivity or blocking transactions and rerun. Verify the serving binding before intervening manually. Never remove a fence on a retired slot. The next schema change reuses the inactive database.

### Disposable data

Hosted pre-apply checks compare provisioning-case pack id, version and hash. Content changes require version bumps or disposable recreation. Offline `--plan` checks pack bindings and migrations but skips database queries.

Only `staging` or `"disposableData": true` in `deploy/environments/<name>.json` recreates mismatches, including known releases. Matching schemas retain cases and run data-only upgrades. For an already served town recreation starts empty in the inactive database. On first installation recreation drops all `clockgrove` and `clockgrove_…` schemas (worlds, games, accounts, journals), preserves roles, `vector` and database, applies `db/schema`, reprovisions and logs `<environment> database recreated: … (the <environment> environment's data is disposable)`. Never enable for persistent player data.

### Private worlds

`privateWorlds` in `deploy/environments/<name>.json` sets the [rule](../protocols/private-worlds.md) for starting private worlds at every deploy: `worldsPerPerson`, and optionally `guestIdleDays` (14), `personIdleDays` (365) and `guestLimit` (1024). It replaces a rule the owner sent. Without it the owner's rule stays. A pack whose [guests](../../packages/world-pack-sdk/docs/visitor-policy/guests.md) may start private worlds, as they may in any open town by default, needs it or a trusted issuer its owner signs in through. The deploy and `--plan` refuse otherwise.

### Player reports

The world operator receives player reports and reads them through `clockgrove.operator_reports` using the `clockgrove_migrator` database login (`MIGRATION_DATABASE_URL`). Deployment checks that access after migrations and before publication.

If the pack allows shared guests or private guests (including play by invitation), `--plan` names the operator without requiring secrets. Deployment requires `TELEMETRY_OTLP_ENDPOINT`, the HTTPS base URL of the OTLP backend feeding Grafana. Put authentication in `TELEMETRY_OTLP_HEADERS` as comma-separated `name=value` pairs with percent-encoded values. Route Grafana alerts to the operator. Preflight checks the configuration locally and cannot confirm alert delivery.

### Players' own words

`playerWords` in `deploy/environments/<name>.json` switches on [acts in a player's own words](../protocols/visitor-anchors.md#referee-budget) at every deploy, for a world whose owner has no sign-in: `allowanceMicrousd` is the most the world may spend on them in all, in millionths of a US dollar. What was spent stays counted, except in a recreated database. It needs `modelGateway`. Without it the owner's setting stays, which is off until the owner changes it: players then have only the listed acts.

## Secrets

The `<environment>.secrets.json` beside each manifest declares names and consumers; `local` and `ci` declare none. Hosted environments declare these:

| Name | Consumer / source |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | OpenTofu Cloudflare provider; narrowly scoped operator credential. |
| `NEON_API_KEY` | OpenTofu Neon provider; isolated operator credential. |
| `INFRA_STATE_ACCESS_KEY_ID` | OpenTofu R2 state backend; the bucket-scoped token's key ID. |
| `INFRA_STATE_SECRET_ACCESS_KEY` | OpenTofu R2 state backend; the bucket-scoped token's secret. |
| `DATABASE_URL` | Hyperdrive runtime-role connection; generated by the deploy. |
| `MIGRATION_DATABASE_URL` | Controlled direct database migration connection. |
| `SUPPORT_DATABASE_URL` | Read-only support connection. |
| `BACKUP_DATABASE_URL` | Backup verification connection. |
| `RUNTIME_SIGNING_SECRET` | Signs the runtime's connection tickets and internal scene join assertions; at least 32 characters. |
| `MANAGEMENT_DATABASE_URL` | Generated direct PostgreSQL `clockgrove_management_reader` connection. |
| `MODEL_PROVIDER_API_KEY` | AI Gateway stored provider key; never an ordinary Worker variable. |
| `TURNSTILE_SECRET_KEY` | Public abuse verification consumer, once composed. |
| `CF_ACCESS_CLIENT_SECRET` | Operations Access service-token consumer. |
| `SENTRY_OTLP_TOKEN` | Observability exporter, once composed. |
| `ARTIFACT_KEYRING` | Artifact KEKs for private conversations and [news registrations](../protocols/world-news.md): `{"version":1,"current":"<kekId>","keys":{"<kekId>":"<base64url 32 bytes>"}}`. Rotate per [database.md](database.md#artifact-key-rotation). [Conversations](../protocols/conversations.md) are stored only under it, so the deploy stops when it is missing or malformed. |

`scripts/check-env-examples.mjs` generates [`.dev.vars.example`](../../.dev.vars.example) (the four Worker secret bindings) and [`.env.example`](../../.env.example) (operator and tooling names) from `requiredSecrets` in [`infra/check-configuration.mjs`](../../infra/check-configuration.mjs) and the first clause of each row above. `pnpm check` refuses drift; `--write` regenerates them.

- Never write a value into the examples, `.env` or `infra/wrangler/.dev.vars`. Wrangler reads that file only for local `wrangler dev` and `wrangler types`.
- A hosted Worker gets its secrets from the operator's secret manager, e.g. `wrangler secret put <NAME> --config <world>/deploy/wrangler/<environment>.json`.
- Never reuse hosted secrets elsewhere. Rotate through the owning consumer, dual-key and reviewed.
- The optional environment secret `TRUSTED_ISSUER_KEYS` holds shared issuer keys ([runtime runbook](runtime.md#trusted-token-issuers)).

### Choosing the model gateway

A world's environment manifest may set `"modelGateway": "vercel"` or `"openrouter"`; naming none publishes nothing new. Its key is a deploy secret, never JSON or a Worker variable: declare `VERCEL_AI_GATEWAY_API_KEY` or `OPENROUTER_API_KEY` (consumer `runtime/model-gateway`) in `<name>.secrets.json` and supply it in the deploy environment (CI: repository secrets `AI_GATEWAY_API_KEY` and `OPENROUTER_API_KEY`). The deploy publishes it as a Worker secret, the name as `MODEL_GATEWAY`. Runtime: [runtime runbook](runtime.md#choosing-the-model-gateway).

With `modelGateway`, `playerMedia` or paid `mediaFactory` supplying a runtime model key, a pack with actors or a visitor policy needs both forms of crisis help before deployment, even when personal details are opted out. Choose a decision model returning probabilities on Vercel or a chat model supporting structured output on OpenRouter.

- In the pack manifest's `policies`, declare a `clockgrove.crisis-referral-policy` resource with `version`, `text`, `resource` and `steering`. Check the help text and contact information for your players' country.
- In `deploy/environments/<name>.json`, set `crisisJudge` to the [crisis referral configuration](runtime.md#crisis-referral). Supply `modelAlias`, `model`, verified input and output `priceUsdPerMTok` and `maxOutputTokens`. Make sure `maxCostMicrousd` covers the request and the entire output allowance. Deployment publishes this as `CRISIS_REFERRAL_CONFIG` and clears it when removed.

A world may also set `"personalDetails"`: `"on"` (the default) or `"opt-out"`, published as `PERSONAL_DETAILS`, and a `moderationJudge` (`modelAlias`, `model`, optional `policyVersion`, `confidenceThreshold`, `maxCostMicrousd`), published as `MODERATION_SHADOW_CONFIG`. An optional `moderationJudge.priceUsdPerMTok` with nonnegative `input` and `output` rates prices local play and stays out of the Worker binding. Without both `modelGateway` and `moderationJudge` the check's models are off, and the deploy refuses unless the world states `"opt-out"`; then passwords and government ids are caught only by the exact checks ([personal details](../protocols/personal-details.md)).

Enable [player files](player-media.md) with the world’s existing storage and a separate check container.

An `mcpApps` list names the [MCP App packages](../protocols/mcp/apps.md) the world includes.

## Planning and cloud tests

`pnpm infra:plan <environment> [--world <dir>]` reports only addresses, actions, resource count and change-set digest. This read-only plan rejects undeclared resources and deletions except of a world's old `cloudflare_ruleset` in routing.

- `local` and `ci` plan offline without credentials and must be empty.
- `development` and `staging` need `CLOUDFLARE_API_TOKEN`, `NEON_API_KEY`, routing metadata and the [state settings](#opentofu-state).

`pnpm test:cloud [environment] [--world <dir>]` (default `staging`) plans twice: same digest, no change. A hosted origin must refuse unauthenticated HTTPS requests with 401 and survive missed and duplicate deliveries. A guest starts, plays, resumes and gives up a private world there, or is refused where the pack admits none. `--world` adds its cloud check (queues, recovery, database, limits), on `ci` per environment.

## Setting up a hosted environment

Follow these steps in order.

1. **GitHub billing.** Keep a valid payment method on the organization. A billing lock refuses every Actions job. Leave `QUALITY_RUNNER` at `ubuntu-26.04` unless you choose a paid runner.
2. **Cloudflare account and zone.** Put the IDs in `safeIds` and the domains in the world's `deploy/environments/<environment>.json`. The zone may be [shared](#putting-a-world-in-a-zone-you-already-use).
3. **Cloudflare Zero Trust.** Choose a team name and plan in the dashboard (Free suffices).
3a. **workers.dev subdomain.** Register the account's `*.workers.dev` subdomain once (`https://dash.cloudflare.com/<account ID>/workers/onboarding`). Wrangler in CI will not publish a Worker with Workflows without one.
3b. **Runtime host.** Use a first-level name, such as `staging.example.org`. Free Universal SSL skips deeper names.
4. **Cloudflare API token** (`CLOUDFLARE_API_TOKEN`), with exactly these permissions:

   | Scope | Permission | For |
   | --- | --- | --- |
   | Account | Workers Scripts: Edit | Workers, Durable Objects and Workflows |
   | Account | Queues: Edit | Queues |
   | Account | Hyperdrive: Edit | The database connection config |
   | Account | AI Gateway: Edit | The AI gateway |
   | Account | Turnstile: Edit | The abuse-verification widget |
   | Account | Access: Service Tokens: Edit | The operations service token |
   | Account | Workers R2 Storage: Edit | The R2 buckets |
   | Account | Workers Observability: Read | Diagnostics only: the cloud check's logs after a server failure, and Wave 3 invocation checks |
   | Zone (the world's zone) | DNS: Edit | The runtime hostname's DNS record |
   | Zone | Workers Routes: Edit | The hostname's Worker route |
   | Zone | Zone WAF: Edit | Removing a world's old zone rulesets (redeploy, retirement) |

   A deploy, a redeploy and a retirement use every row but Zone WAF: Edit and Workers Observability: Read; without the latter the cloud check cannot attach the Worker's logs to a server failure. Zone WAF: Edit only deletes a world's old zone rulesets on a redeploy or retirement. A ruleset holding a rule the engine did not write (its own match only the world's host, or a Free zone's `/v1/*`) is refused: move that rule out first.

   Wave 3 staging measurements additionally require [Account Analytics Read](https://developers.cloudflare.com/analytics/graphql-api/getting-started/authentication/api-token-auth/).

5. **OpenTofu state bucket.** Create an R2 bucket in the same account, with the location hint nearest the database (`wnam`), and an R2 API token with Object Read & Write on that bucket only. Its key ID and secret become `INFRA_STATE_ACCESS_KEY_ID` and `INFRA_STATE_SECRET_ACCESS_KEY`.
6. **Neon.** Create an organization API key (`NEON_API_KEY`). On Neon Free, keep retention at the Free maximum and compute within 2 CU. The config sets no suspend timeout; Free refuses one.
7. **GitHub environment.** Create the environment with a required reviewer ([Staging sign-off](#staging-sign-off)). Add the secrets `CLOUDFLARE_API_TOKEN`, `NEON_API_KEY`, `RUNTIME_SIGNING_SECRET` (at least 32 characters, no surrounding white space), `INFRA_STATE_ACCESS_KEY_ID`, `INFRA_STATE_SECRET_ACCESS_KEY`, `ARTIFACT_KEYRING`, for staging `TRUSTED_ISSUER_KEYS`, and [telemetry](runtime.md#moderation-telemetry)'s `TELEMETRY_OTLP_ENDPOINT`, `TELEMETRY_OTLP_HEADERS`. Org `AI_GATEWAY_API_KEY` feeds staging's demo. Add the variable `INFRA_STATE_BUCKET`. The variables `REPOSITORY_DEPLOYMENT_ENABLED`, `OWNER_SETUP_READY` and `ACTIVATION_PREREQUISITES_READY` are no longer read; delete them if set.
8. **First deploy.** [Cut a release candidate](release.md#release-candidates), [dispatch the deploy](#deploying-a-world) and approve it. Deployment finishes with `pnpm infra:plan` and `pnpm test:cloud` against the published world.

### When a deploy fails

The deploy prints the cause, never secrets:

| The log says | Cause | Fix |
| --- | --- | --- |
| Job never started; "account is locked due to a billing issue" | GitHub billing | Step 1 |
| `missing CLOUDFLARE_API_TOKEN` (or another secret) although the environment has it | The caller passed no secrets | The calling workflow (`release.yml` for the fixture world) must call `deploy.yml` with `secrets: inherit` |
| `authenticated Cloudflare … unavailable (<endpoint>, HTTP <status>: <code> …)` | A missing token permission, or no Zero Trust (`access/service_tokens`) | Step 4 or 3 |
| `OpenTofu <stage> apply failed; <summary> at <resource> (codes …): <provider message>` | The provider refused that resource | A 403 or Cloudflare code 10000 is a token permission (step 4) |
| `… at neon_project.world[0] …: … not permitted on this account` | A setting the Neon plan refuses | Step 6 |
| `Cloudflare account workers.dev subdomain unavailable …` | No workers.dev subdomain | Step 3a |
| `database migrations` fails with `available pgvector extension must be pgvector 1.0.x, or 0.8.6 or later in 0.8; found <version>` | Neon ships an unaccepted pgvector version | Accept it in `assertSupportedPgvectorVersion` (`scripts/database/lib.mjs`) |
| `the database already holds another clockgrove schema: …` | Unrecognized stamp | Investigate. Choose a compatible qualified candidate. Never relabel/discard data |
| `database locale` refusal | Wrong locale | Verify [locale](database.md#text-search-locale). Only recreate [disposable data](#disposable-data) |
| `world provisioning failed; <reason>` | What `<reason>` names | Fix it; dispatch again |
| No successful dispatched Quality run | No candidate cut or finished | [Cut one](release.md#release-candidates) |

### Putting a world in a zone you already use

A world owns only its hostname (`domains.runtime`, unused elsewhere): a proxied CNAME to `domains.dnsTarget` and the route `<host>/*`. It changes no zone setting, ruleset or WAF rule; those stay the owner's.

- **Routes.** The most specific route wins: `*.example.com/*` yields to the world's, but a route like `<host>/api/*` shadows it. The world's route matches no other host.
- **SSL/TLS.** Full or Full (strict); the Worker refuses plain HTTP itself.
- **Several worlds.** `cave.example.com` and `fixture.example.com` share nothing; redeploying or retiring one leaves the other serving.

A world's old zone rulesets stay until its redeploy publishes the Worker; routing then deletes them. An earlier failure keeps them.

### Moving a deployment to the Clockgrove names

Resources are named `clockgrove-<world>--<environment>--<resource>`, `<world>` being the manifest `id`'s slug (`scripts/world/repository.mjs`); no two pairs share one. The AI Gateway, refused with `--`, is `clockgrove-<world>_<environment>_models`. Names over 63 characters are refused. A rename cannot happen in place (`prevent_destroy`, a renamed Worker is new): retire, then deploy fresh. The old names are in the last-deployed commit's files.

**What it loses:** Durable Objects and Workflows; queued messages; uncopied R2 objects; the Neon database and its restore window; metrics history; generated passwords, Turnstile keys and the Access token; hand-set Worker secrets; availability from step 3 to step 6. The state bucket, GitHub environment, secrets and variables stay.

The hand-dispatched **Retire a deployment** workflow (`.github/workflows/retire.yml`) does steps 1 to 5. Give it `environment`, the last-deployed `commit` and `dry_run`; after its reviewer, it runs `pnpm infra:retire <environment> <commit> --world worlds/fixture [--delete]`. It refuses a commit naming anything outside the pair's prefix.

1. **Hold deploys.** It refuses a live Guarded release run or held lock.
2. **Back up.** It prints the newest state backup key.
3. **Delete the old Worker** and its Workflows, after detaching it from its Queues (code 10064 otherwise).
4. **Destroy the old resources.** It empties the three buckets and applies a reviewed `tofu plan -destroy` without `prevent_destroy`. It refuses a plan deleting a name the commit did not deploy. Deletes answered 404 leave state.
5. **Check.** No old name but the metrics dataset remains in Cloudflare or Neon.

Review a dry run's list, then dispatch without `dry_run`. Stopped midway, dispatch again. See [Held lock](#held-lock) and [Lost state](#lost-state).

6. **Deploy** as in [Setting up a hosted environment](#setting-up-a-hosted-environment), step 8; set hand-set secrets again.
7. **Verify.** `pnpm infra:plan staging --world worlds/fixture` shows no change; `pnpm test:cloud staging --world worlds/fixture` passes.

## Protected deployment and recovery

- The deploy's admission job reads the target with the [get-an-environment API](https://docs.github.com/en/rest/deployments/environments#get-an-environment); every environment needs exactly one required-reviewers rule; a missing or undeclared environment fails. That reviewer is the gate; no repository variable enables deploys.
- The caller calls `deploy.yml` with `secrets: inherit`; a called workflow otherwise gets none. Each step maps only its secrets.
- A deploy starts only when dispatched; a cut candidate deploys nothing by itself.
- Deploys serialize per environment and are never cancelled.

### Staging sign-off

The environment's required reviewer approves the waiting job; the deploy first verifies the candidate's Quality evidence. It binds only the hosted run: a credential holder deploys with `pnpm world:deploy`, OpenTofu or Wrangler regardless ([Deploying a world](#deploying-a-world)).

### Runner

The deploy runs on a fresh GitHub `ubuntu-26.04` VM: 45-minute timeout, no cache.

For player checks or world media, deploy stages the media command and its runtime dependencies on the Linux x64 runner. Before OpenTofu starts, it checks the Cloudflare registry for the Worker’s media image by content hash. Only a missing tag needs Docker to build and push. Both container classes use that tag. The image has up to 900 seconds within the 30-minute deploy budget. If it fails or times out, rerun the deploy. A completed upload can be reused even when the runner missed the response.

### OpenTofu state

Hosted environments keep state in R2 (S3-compatible backend) at `<world>/<environment>/terraform.tfstate`, endpoint `https://<cloudflareAccountId>.r2.cloudflarestorage.com`. An R2 conditional-write lock object stops concurrent runs. State has no OpenTofu encryption; R2 encrypts at rest and only the bucket-scoped token reaches it.

| Name | Kind | Value |
| --- | --- | --- |
| `INFRA_STATE_BUCKET` | Environment variable | The R2 bucket's name. |
| `INFRA_STATE_ACCESS_KEY_ID`, `INFRA_STATE_SECRET_ACCESS_KEY` | Environment secrets | The bucket-scoped token's key ID and secret. |

- Plans run in a temporary `infra/` copy, removed after.
- After each successful apply the deploy writes `<world>/<environment>/backups/<UTC time>-<stage>-<commit>.tfstate` and keeps the newest 15.

`pnpm infra:state <command> <environment> --world <dir>` (state settings in the shell) never prints state:

| Command | Effect |
| --- | --- |
| `lock <environment>` | Names the held lock's holder, operation, age and lock ID. |
| `unlock <environment> <lock ID>` | Deletes the lock if the ID matches and it is at least 60 minutes old. |
| `backups <environment>` | Lists backups, oldest first. |
| `restore <environment> <key> [--replace]` | Copies a backup to the state object under the lock. Refuses while locked, or over existing state without `--replace`, which first saves it as a `-replaced` backup. |

#### A removed database role

A deploy refuses a plan that deletes an owned resource. The plan holds no `clockgrove_auth_verifier` role (key `authentication`), but an environment deployed with one keeps its password in state. Before the next deploy, from a copy of `infra/opentofu` with the generated backend, run once:

```bash
tofu state rm 'random_password.database["authentication"]'
```

Roles outlive a recreated database, and `wrangler secret bulk` never removes secrets. Once per hosted environment, as the Neon project owner, on the environment's database:

```sql
DROP OWNED BY clockgrove_auth_verifier, clockgrove_mcp_auth_writer;
DROP ROLE IF EXISTS clockgrove_auth_verifier;
DROP ROLE IF EXISTS clockgrove_mcp_auth_writer;
```

Then run `pnpm exec wrangler secret delete AUTH_DATABASE_URL --config <world>/deploy/wrangler/<environment>.json`, and the same for `BETTER_AUTH_SECRET`.

#### Lost state

The Neon project, Turnstile widget and Access service token lack unique names. When state does not record one, the deploy and `infra:plan` look it up by name and refuse if it exists.

Restore the newest backup:

```bash
pnpm infra:state backups staging --world worlds/fixture
pnpm infra:state restore staging <key> --replace --world worlds/fixture
```

Resources a later failed apply created are not in the backup; `tofu import` each into the bucket's state before deploying. Never delete a resource to get past the refusal.

#### Held lock

An interrupted run leaves `<world>/<environment>/terraform.tfstate.tflock`. The deploy and `infra:plan` refuse with its holder, age and ID. Nothing clears it automatically.

Clear it only when nothing (deploy, `infra:plan`, `test:cloud`) runs against that environment: `pnpm infra:state unlock staging <lock ID> --world worlds/fixture`. Handle resources an interrupted apply created as under [Lost state](#lost-state).

After `stopped: no result within <n> s` at an OpenTofu call:

1. If OpenTofu was killed after the grace, the lock is held; clear it once 60 minutes old. Otherwise OpenTofu released it; confirm with `pnpm infra:state lock staging --world worlds/fixture`.
2. For a provision call, check the Neon project's operations (console or `GET /projects/<id>/operations`). The provider waits forever on one that ended `failed`, `cancelled` or `skipped`; dispatch only once Neon resolved it.
3. Dispatch again. A timed-out call is never retried within a deploy.

`not started: ... budget`: earlier calls were slow; find why, dispatch again.

#### Database and publication timeouts

Verify remote completion before redispatch.

- **`reviewed database-role grants`** Verify session exit (`pg_stat_activity`, `pg_locks`) and roles against `deployment-grants.sql`.
- **`database migrations`** After session exit, compare `SELECT obj_description(to_regnamespace('clockgrove'), 'pg_namespace');` with `clockgrove_release.named_upgrades`' latest [stamp](database.md#schema-upgrades). Check the candidate database separately from the serving version’s binding. After correction, retry that candidate only at previous/target stamp.
- **`Wrangler Worker publication`** Check whether Wrangler uploaded or activated the version with release secret bindings. Routing remains pending.

Migration/apply/publication failures, including timeouts, yield `unknown`. Failed migrations preserve schemas. Read the first error.

### Database roles

Database owner `clockgrove_migrator` is the sole Neon API role (`neon_role.database["migrations"]`). [API roles](https://neon.com/docs/manage/roles) irrevocably inherit `neon_superuser`, so SQL creates restricted roles.

After provisioning, deployment waits up to 180 seconds for Neon. `clockgrove_migrator` runs [`deployment-grants.sql`](../../scripts/database/deployment-grants.sql) atomically.

1. It rejects restricted roles with memberships or outside `clockgrove_migrator` administration.
2. It creates any missing `clockgrove_runtime`, `clockgrove_support`, `clockgrove_backup`, `clockgrove_management_reader` and `clockgrove_mcp_secrets`, with no elevated attributes.
3. It sets passwords from `random_password.database["<key>"]`. Only fixture staging enables `clockgrove_mcp_secrets` (`mcpSecrets`) and creates `clockgrove_research_executor` (`researchExecutor`) logins.
4. It refuses any role left elevated, then revokes `CREATE` on schema `public` and the database from `PUBLIC`.

Passwords reach `psql` only on standard input ([`deployment-roles.mjs`](../../scripts/database/deployment-roles.mjs)) as bound parameters, never in statement text or logs; `pnpm run test:db` proves it. They still leak with `log_statement = all`, a low `log_min_duration_statement` or `pg_stat_statements.track = all`. None is Neon's default.

After fixture staging migration, the migrator applies [research grants](../../scripts/database/research-grants.sql) atomically. Deployment verifies effective privileges, forced RLS and migrator ownership before publication. Guest admission uses the runtime Hyperdrive binding. Only fixture staging receives `MCP_SECRETS_DATABASE_URL` and `RESEARCH_EXECUTOR_DATABASE_URL`. Retirement destroys both passwords and their Neon project.

**Rotating a generated password.** With the lock held and a backup taken, run `tofu state rm 'random_password.database["<key>"]'`, then deploy. Reader connections fail until secret publication. The runtime key cannot rotate this way, because Hyperdrive carries its password. A failed release restores the prior reader passwords. Restore the pre-rotation state backup before attempting a new rotation.

**Restricted roles** have no `neon_role`. Deployment rejects state containing one. `pnpm infra:state restore` rejects such backups when a corresponding generated password exists elsewhere.

### Deploy phases

Preflight checks five required secrets, routing metadata, both readiness variables, `RUNTIME_SIGNING_SECRET`, workers.dev subdomain, state lock and lost resources. Preflight (and `pnpm world:deploy --plan`) refuses an unknown [model gateway](#choosing-the-model-gateway), or one whose key is undeclared or absent.

- Build database URLs in memory from `database_credentials`. Readers use `sslmode=verify-full`.
- Only the fixture staging Worker receives `MCP_CREDENTIAL_KEY` derived via HKDF-SHA256 (UTF-8 `RUNTIME_SIGNING_SECRET`, empty salt, info `clockgrove/fixture/staging/mcp-credential/v1`, 32 bytes, unpadded base64url). After signing-secret rotation, re-encrypt MCP credentials or reinstall integrations.
- Fixture staging alone publishes nonblank `VERCEL_AI_GATEWAY_API_KEY` as `QUALIFICATION_DEMO_GATEWAY_KEY` (Wave 8) and `RUBRIC_PILOT_GATEWAY_KEY` (conversation pilot). To preserve scripted probes, omit Worker-wide `VERCEL_AI_GATEWAY_API_KEY` and `ANTHROPIC_API_KEY` bindings.
- `RUNTIME_ORIGIN` is `https://` plus `domains.runtime`. `PROVIDER_ENVIRONMENT` matches the manifest environment.

Each OpenTofu stage (provision, bindings, routing) applies its saved, reviewed plan unchanged. Review permits only declared resources and create/read/update/no-op actions. Provision may drop the passwords of retired logins from state. The shared login remains valid until activation succeeds, when the migrator clears its password and disables login. Routing may also delete old `cloudflare_ruleset`s. Routing requires role checks, migrations and Worker publication.

Provision uses `-parallelism=1` because Neon rejects concurrency (HTTP 423). Retry Neon-only apply failures after 15, 30 and 60 seconds (four runs maximum, `provisionRetry` in `scripts/ci/evidence.mjs`). Never retry failed Neon project creation.

| Limit (`tofuLimits` in `scripts/ci/deploy.mjs`) | Value |
| --- | --- |
| Budget from deploy start | 30 minutes |
| OpenTofu apply | 10 minutes; starts only if all 10 fit |
| Other OpenTofu calls, psql, migrations, Wrangler publications | 5 minutes; start only with 1 minute left |
| Grace between SIGINT and SIGKILL | 2 minutes |

Budget refusals report `failed` (reason `budget`), timeouts `unknown` (reason `timeout`). The Neon provider 0.1.15 ignores OpenTofu's stop, so a stuck Neon operation ends in SIGKILL with the lock held.

Nonzero exit marks both a state-changing phase (`mayChangeState` in `scripts/ci/evidence.mjs`) and deployment `unknown`.

Support, backup, model, Turnstile, Access and observability secrets are declared but not yet consumed.
