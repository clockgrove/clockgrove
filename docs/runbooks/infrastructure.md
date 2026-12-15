# Infrastructure and environments

Tool pins are in the [development reference](development.md#tools).

## Validation

`pnpm run infra:validate` needs no credentials and creates nothing. It type-checks the Zod environment schema (`infra/environment-schema.ts`), runs the infrastructure tests, installs the pinned providers temporarily, runs `tofu fmt -check` and `tofu validate` without a backend, and dry-runs every Wrangler configuration, `--world`'s (default fixture).

- Providers come from the mirror `scripts/ci/toolchain.sh opentofu-providers` fills, else from the OpenTofu registry. `tofu init -lockfile=readonly` refuses any hash not in `infra/opentofu/.terraform.lock.hcl`.
- Every Wrangler configuration enables `nodejs_compat` for the `pg` driver.
- `pnpm check` checks every manifest and scans HEAD, the index and the working tree for secret-shaped values, with no exemptions.
- Infra CLIs and the deploy print only through `maskedOutput` (`scripts/check-secrets.mjs`), masking those and the shell's secrets.

## What owns what

[`runtimeBindingManifest`](../../apps/runtime/src/cloudflare-entry.ts) is the exact deployment surface. Wrangler owns:

- three SQLite Durable Objects and nine Workflows;
- three queue consumers (`max_retries: 30`) and three dead-letter producers, which take a refused message at once;
- the `ARTIFACTS_BUCKET` and `ASSETS_BUCKET` R2 bindings and the `METRICS` Analytics Engine dataset (created on first write);
- crons and Worker observability.

OpenTofu (`infra/opentofu/main.tf`) owns the queues and dead-letter queues, three R2 buckets (artifacts, assets, backups; expiry only under `ephemeral/`), Hyperdrive, AI Gateway, Turnstile, an Access service token, DNS, the Worker route, the WAF and rate-limit rulesets, the Neon project, branch, database and migration role, and the other roles' generated passwords.

The deploy adds the `HYPERDRIVE` binding at publication; the backups bucket stays unbound. Keep queue names, DLQ targets and `_QUEUE_NAME` values identical. Grants, pgvector and the schema belong to the [database runbook](database.md#schema-ownership-and-roles).

## Environments

| Environment | Operation |
| --- | --- |
| `local`, `ci` | Local Wrangler, isolated PostgreSQL and fixture models; no cloud resources or secrets. |
| `development` | `clockgrove-clockgrove-test-world--development--*` resources; the fixture world's development deployment. |
| `staging` | `clockgrove-clockgrove-test-world--staging--*` resources; the validation deployment of release candidates. |

Clockgrove has no deployment of its own. A world (a pack, a `CLOCKGROVE_COMMIT` pin and `deploy/` inputs) deploys into its developer's accounts: `pnpm world:deploy --world <dir> --environment <name>` deploys the pin's qualified candidate, provisions the world's pack and reports where it is served; `--plan` needs no account. Commands on a world's environment take `--world <dir>`; the fixture world's are in `worlds/fixture/deploy/`.

## Deploying a world

A world repository deploys its world (its pack and its pinned Clockgrove commit) into its own Cloudflare and Neon accounts with Clockgrove's tooling. Clockgrove holds none of its credentials. `scripts/world/repository.mjs` reads this layout:

| Path | Holds |
| --- | --- |
| `manifest.json` | The world's `id` and pack version. |
| `CLOCKGROVE_COMMIT` | The Clockgrove commit the world is pinned to: a qualified `main` commit. |
| `deploy/environments/<name>.json` | One declared environment ([manifest fields](#environments)). |
| `deploy/environments/<name>.secrets.json` | Its secret names and consumers ([Secrets](#secrets)). |
| `deploy/wrangler/<name>.json` | Its Wrangler configuration. |

Each world owns its environments, `production` included. Declaring an environment enables it. A hosted deploy also needs a GitHub environment of the same name in the world repository with exactly one required-reviewers rule; that reviewer approves each deploy.

- `pnpm world:deploy --world <dir> --environment <name> --plan` checks the world and prints the plan without an account.
- `pnpm world:deploy --world <dir> --environment <name>` deploys with the caller's credentials. A direct run by a credential holder is the intended path.
- The hosted path is the reusable workflow `.github/workflows/deploy.yml`. A world repository calls it from its own workflow:

  ```yaml
  jobs:
    deploy:
      uses: clockgrove/clockgrove/.github/workflows/deploy.yml@<CLOCKGROVE_COMMIT>
      with:
        world: .
        environment: ${{ inputs.environment }}
        candidate: <CLOCKGROVE_COMMIT>
        quality_run_id: ${{ inputs.quality_run_id }}
        artifact_id: ${{ inputs.artifact_id }}
      secrets: inherit
  ```

  `candidate` is the world's pin, `quality_run_id` its successful dispatched Quality run on Clockgrove and `artifact_id` that run's `quality-evidence` artifact. The secrets are the world repository's GitHub environment secrets.

Admission (`scripts/ci/select-candidate.mjs --admit-environment`) refuses an undeclared environment and one without its single required reviewer. The release guard (`scripts/ci/world-release.mjs`) then deploys only a qualified candidate after approval, and writes an evidence record naming the world `id`, its pack version and the Clockgrove commit. The run uploads it as `deployment-<environment>-<candidate>`.

To require approval on an environment (`production` above all), keep its cloud and state credentials only as secrets of its approval-guarded GitHub environment. Then only the approved hosted run can reach them.

Clockgrove's fixture world deploys through the same path. **Guarded release** (`.github/workflows/release.yml`) is dispatched by hand with `environment`, `candidate` (the commit `worlds/fixture` is pinned to), `quality_run_id` and `artifact_id`; its one job calls `deploy.yml` with `world: worlds/fixture` and `secrets: inherit`. Nothing deploys automatically when a candidate is cut. Clockgrove has no `production` deployment of its own.

Each environment manifest (`infra/environments/` or a world's `deploy/environments/`) holds resource names, domains, `cloudflareZonePlan`, `safeIds` (Cloudflare account and zone IDs), retention, budgets, compatibility date, model aliases and `authentication`. Unknown fields are refused. Zero IDs and `example.org` domains are placeholders. A zone allows one entry-point ruleset per phase, so each hosted environment needs its own zone.

`cloudflareZonePlan` (`free`, or `paid` for Pro and up) picks the rate-limit rule; Free allows only the Path field and 10-second periods ([Cloudflare rate limiting](https://developers.cloudflare.com/waf/rate-limiting-rules/#availability)):

| Zone plan | Environments | Rule |
| --- | --- | --- |
| `free` | `staging` (zone `clockgrove.dev`), `development`, `local`, `ci` | `/v1/*` on every host of the zone; blocks a client IP for 10 s after `ceil(budgets.requestsPerMinute / 6)` requests in 10 s. |
| `paid` | Optional zone plan | The runtime host; blocks a client IP for 60 s after `budgets.requestsPerMinute` requests in 60 s. |

`retention.databaseSeconds` is Neon's `history_retention`. `staging` sets 21600, the Neon Free maximum ([Neon plans](https://neon.com/docs/introduction/plans)); `development` sets 604800.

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
| `WORLD_AUTHORIZATION_DATABASE_URL` | Generated direct PostgreSQL `clockgrove_world_reader` connection. |
| `MODEL_PROVIDER_API_KEY` | AI Gateway stored provider key; never an ordinary Worker variable. |
| `TURNSTILE_SECRET_KEY` | Public abuse verification consumer, once composed. |
| `CF_ACCESS_CLIENT_SECRET` | Operations Access service-token consumer. |
| `SENTRY_OTLP_TOKEN` | Observability exporter, once composed. |
| `ARTIFACT_KEYRING` | Artifact encryption KEKs, consumed by private conversations only: `{"version":1,"current":"<kekId>","keys":{"<kekId>":"<base64url 32 bytes>"}}`. Rotate per [database.md](database.md#artifact-key-rotation). Without it, [conversations](../protocols/conversations.md) answer `503 conversation_unavailable`. The deploy pushes it and refuses a malformed one. |

`scripts/check-env-examples.mjs` generates [`.dev.vars.example`](../../.dev.vars.example) (the four Worker secret bindings) and [`.env.example`](../../.env.example) (operator and tooling names) from `requiredSecrets` in [`infra/check-configuration.mjs`](../../infra/check-configuration.mjs) and the first clause of each row above. `pnpm check` refuses drift; `--write` regenerates them.

- Never write a value into the examples, `.env` or `infra/wrangler/.dev.vars`. Wrangler reads that file only for local `wrangler dev` and `wrangler types`.
- A hosted Worker gets its secrets from the operator's secret manager, e.g. `wrangler secret put <NAME> --config <world>/deploy/wrangler/<environment>.json`.
- Never reuse hosted secrets elsewhere. Rotate through the owning consumer, dual-key and reviewed.
- The optional environment secret `TRUSTED_ISSUER_KEYS` holds shared issuer keys ([runtime runbook](runtime.md#trusted-token-issuers)).

## Planning and cloud tests

`pnpm infra:plan <environment> [--world <dir>]` makes a read-only plan and never applies. It prints only addresses, actions, the resource count and a change-set digest. It fails on a deletion or an undeclared resource.

- `local` and `ci` plan offline without credentials and must be empty.
- `development` and `staging` need `CLOUDFLARE_API_TOKEN`, `NEON_API_KEY`, routing metadata and the [state settings](#opentofu-state).

`pnpm test:cloud [environment] [--world <dir>]` (default `staging`) plans twice: same digest, no change. A hosted origin must refuse unauthenticated HTTPS requests with 401 and survive missed and duplicate deliveries. `--world` adds its cloud check (queues, recovery, database, limits), on `ci` per environment.

## Setting up a hosted environment

Do these in order for a new hosted environment; the first deploy fails by name on a skipped step.

1. **GitHub billing.** Keep a valid payment method on the organization. A billing lock refuses every Actions job. Leave `QUALITY_RUNNER` at `ubuntu-26.04` unless you choose a paid runner.
2. **Cloudflare account and zone.** Put the IDs in `safeIds`, the plan in `cloudflareZonePlan`, and the domains, in the world's `deploy/environments/<environment>.json`. Use a zone no other application uses.
3. **Cloudflare Zero Trust.** Open Zero Trust in the dashboard once and choose a team name and plan (Free is enough).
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
   | Account | Workers Observability: Read | Cloud-suite failure logs |
   | Zone (the environment's zone) | DNS: Edit | The DNS record |
   | Zone | Workers Routes: Edit | Routing the zone to the Worker |
   | Zone | Zone WAF: Edit | The rate-limit and firewall rules |

5. **OpenTofu state bucket.** Create an R2 bucket in the same account and an R2 API token with Object Read & Write on that bucket only. Its key ID and secret become `INFRA_STATE_ACCESS_KEY_ID` and `INFRA_STATE_SECRET_ACCESS_KEY`.
6. **Neon.** Create an organization API key (`NEON_API_KEY`). On Neon Free, keep retention at the Free maximum and compute within 2 CU. The config sets no suspend timeout; Free refuses one.
7. **GitHub environment.** Create the environment with a required reviewer ([Staging sign-off](#staging-sign-off)). Add the secrets `CLOUDFLARE_API_TOKEN`, `NEON_API_KEY`, `RUNTIME_SIGNING_SECRET` (at least 32 characters, no surrounding white space), `INFRA_STATE_ACCESS_KEY_ID`, `INFRA_STATE_SECRET_ACCESS_KEY`, `ARTIFACT_KEYRING` and, for staging, `TRUSTED_ISSUER_KEYS`. Add the variable `INFRA_STATE_BUCKET`. The variables `REPOSITORY_DEPLOYMENT_ENABLED`, `OWNER_SETUP_READY` and `ACTIVATION_PREREQUISITES_READY` are no longer read; delete them if set.
8. **First deploy.** [Cut a release candidate](release.md#release-candidates), then run **Guarded release** (or the world repository's caller) with `environment`, `candidate`, `quality_run_id` and `artifact_id`. Approve the waiting job. The deploy ends with `pnpm infra:plan` and `pnpm test:cloud` against what it published.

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
| `database migrations` fails with `available pgvector extension must be exactly one of …; found <version>` | Neon ships an unaccepted pgvector version | Add it to `supportedPgvectorVersions` in `scripts/database/lib.mjs` |
| `database migrations` fails with `the database already holds another clockgrove schema; …` | Another baseline; `staging` recreates it, logging `staging database recreated: …` ([database runbook](database.md)) | Delete the Neon database (its data is lost), run `tofu state rm 'neon_database.world[0]'` as [below](#a-removed-database-role), dispatch again |
| `database migrations` refuses the `database locale` | Another locale | Recreate it as [printed](database.md#text-search-locale) |
| `world provisioning failed; <reason>` | What `<reason>` names | Fix it; dispatch again |
| No successful dispatched Quality run | No candidate cut or finished | [Cut one](release.md#release-candidates) |

### Moving a deployment to the Clockgrove names

Resources are named `clockgrove-<world>--<environment>--<resource>`, `<world>` being the slug of the manifest `id` (`scripts/world/repository.mjs`), so no two pairs share a name. Names over 63 characters are refused. No rename happens in place: the plan review refuses replacing queues, buckets, Hyperdrive and the Neon database (`prevent_destroy`), a zone holds one ruleset per phase and a renamed Worker is new; retire, then deploy fresh. The old names are in the last-deployed commit's files.

**What it loses:** Durable Objects and Workflows; queued messages; uncopied R2 objects; the Neon database and its restore window; metrics history; generated passwords, Turnstile keys and the Access token; hand-set Worker secrets; availability from step 3 to step 6. The state bucket, GitHub environment, secrets and variables are kept.

The hand-dispatched **Retire a deployment** workflow (`.github/workflows/retire.yml`) does steps 1 to 5. Give it `environment`, the last-deployed `commit` and `dry_run`; it waits for its required reviewer and runs `pnpm infra:retire <environment> <commit> --world worlds/fixture [--delete]`. It refuses a commit naming anything outside the pair's prefix.

1. **Hold deploys.** It refuses a live Guarded release run or held lock.
2. **Back up.** It prints the newest state backup key.
3. **Delete the old Worker** and its Workflows, after detaching it from its Queues (Cloudflare refuses otherwise, code 10064).
4. **Destroy the old resources.** It empties the three buckets and applies a reviewed `tofu plan -destroy` without `prevent_destroy`. It refuses a plan deleting a name the commit did not deploy.
5. **Check.** No old name but the metrics dataset remains in Cloudflare or Neon.

Review a dry run's list, then dispatch without `dry_run`. Stopped midway, dispatch again. See [Held lock](#held-lock) and [Lost state](#lost-state).

6. **Deploy** as in [Setting up a hosted environment](#setting-up-a-hosted-environment), step 8; set hand-set secrets again.
7. **Verify.** `pnpm infra:plan staging --world worlds/fixture` shows no change; `pnpm test:cloud staging --world worlds/fixture` passes.

## Protected deployment and recovery

- The deploy's admission job reads the target with the [get-an-environment API](https://docs.github.com/en/rest/deployments/environments#get-an-environment); every environment needs exactly one required-reviewers rule; a missing or undeclared environment fails. That reviewer is the gate; no repository variable enables deploys.
- The caller calls `deploy.yml` with `secrets: inherit`; a called workflow otherwise gets none. Each step maps only the secrets it uses.
- A deploy starts only when dispatched; a cut candidate deploys nothing by itself.
- Deploys serialize per environment and are never cancelled.

### Staging sign-off

The environment's required reviewer approves the waiting job; the deploy first verifies the candidate's Quality evidence. It binds only the hosted run: a credential holder deploys with `pnpm world:deploy`, OpenTofu or Wrangler regardless ([Deploying a world](#deploying-a-world)).

### Runner

The deploy runs on a fresh GitHub-hosted `ubuntu-26.04` VM: 45-minute timeout, no cache.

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

A timeout here leaves the deployment `unknown`; the remote operation may have completed. Before dispatching again:

- **`reviewed database-role grants`:** confirm the session ended (`pg_stat_activity`, `pg_locks`) and check roles against `deployment-grants.sql`.
- **`database migrations`:** check for a surviving session. Outside `staging`, if the `clockgrove` schema exists, recreate the database as above.
- **`Wrangler Worker publication`:** check whether the version with the release's secret bindings was uploaded or activated. Routing has not run.

A failed migration, apply or publication is also `unknown`. A failed migration leaves the schema it found; read the first error line.

### Database roles

`clockgrove_migrator` is the only Neon API role (`neon_role.database["migrations"]`) and owns the database. Neon makes every API role a member of `neon_superuser`, irrevocably ([Neon roles](https://neon.com/docs/manage/roles)), so the other roles are created with SQL.

After provisioning, the deploy waits up to 180 seconds for Neon operations, then runs [`deployment-grants.sql`](../../scripts/database/deployment-grants.sql) as `clockgrove_migrator` in one transaction. The SQL:

1. refuses an existing restricted role that is a member of any role or not administered by `clockgrove_migrator`;
2. creates any missing `clockgrove_runtime`, `clockgrove_support`, `clockgrove_backup`, `clockgrove_management_reader`, `clockgrove_world_reader` and `clockgrove_mcp_secrets`, with no elevated attributes;
3. sets each login role's password from `random_password.database["<key>"]`; `clockgrove_mcp_secrets` is NOLOGIN;
4. refuses any role left elevated, then revokes `CREATE` on schema `public` and the database from `PUBLIC`.

Passwords reach `psql` only on standard input ([`deployment-roles.mjs`](../../scripts/database/deployment-roles.mjs)) as bound parameters, never in statement text or logs; `pnpm run test:db` proves it. They still leak with `log_statement = all`, a low `log_min_duration_statement` or `pg_stat_statements.track = all`. None is Neon's default.

Before publishing, the deploy checks effective privileges through inherited memberships, forced RLS and migrator ownership; a failure blocks publication.

**Rotating a generated password.** With the lock held and a backup taken, run `tofu state rm 'random_password.database["<key>"]'`, then deploy. Reader connections fail until secret publication. The runtime key cannot rotate this way, because Hyperdrive carries its password.

**No restricted Neon API roles.** No `neon_role` is declared for restricted roles. The deploy refuses a state holding one, and `pnpm infra:state restore` refuses such a backup when that role's password exists elsewhere.

### Deploy phases

Before provisioning, the deploy checks the five required secrets, routing metadata, both readiness variables, `RUNTIME_SIGNING_SECRET`, the workers.dev subdomain, the state lock and lost resources.

- Database URLs are generated in memory from the `database_credentials` output. Reader URLs use `sslmode=verify-full`.
- `RUNTIME_ORIGIN` is `https://` plus `domains.runtime`; `PROVIDER_ENVIRONMENT` is the manifest environment.

Each OpenTofu stage (provision, bindings, routing) saves a plan, reviews it and applies exactly that plan. Review allows only declared resources and create, read, update and no-op actions. Routing runs only after role checks, migrations and Worker publication.

Provision applies with `-parallelism=1`, because Neon refuses concurrent operations with HTTP 423. A provision apply failing only at Neon resources is retried, up to four runs, 15, 30 and 60 seconds apart (`provisionRetry` in `scripts/ci/evidence.mjs`). A failed Neon project create is never retried.

| Limit (`tofuLimits` in `scripts/ci/deploy.mjs`) | Value |
| --- | --- |
| Budget from deploy start | 30 minutes |
| OpenTofu apply | 10 minutes; starts only if all 10 fit |
| Other OpenTofu calls, psql, migrations, Wrangler publications | 5 minutes; start only with 1 minute left |
| Grace between SIGINT and SIGKILL | 2 minutes |

A call the budget refuses is `failed` with reason `budget`. A timed-out call is `unknown` with reason `timeout`. The Neon provider 0.1.15 ignores OpenTofu's stop, so a stuck Neon operation ends in SIGKILL with the lock held.

A phase that may change state (`mayChangeState` in `scripts/ci/evidence.mjs`) is `unknown` when it exits non-zero, and so is the deployment.

Support, backup, model, Turnstile, Access and observability secrets are declared but not yet consumed.
