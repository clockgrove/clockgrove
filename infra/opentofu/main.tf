variable "preserve_bindings" {
  type    = bool
  default = false
}
variable "preserve_public_activation" {
  type    = bool
  default = false
}
# Whether the state holds the media desk's keys and its route: both are kept, unchanged, by the
# provision and bindings plans, and a desk turned off loses them only in the routing plan, after
# the deploy has removed its Worker and container.
variable "media_desk_keys" {
  type    = bool
  default = false
}
variable "preserve_media_desk_route" {
  type    = bool
  default = false
}
variable "activation_stage" {
  type    = string
  default = "provision"
  validation {
    condition     = contains(["provision", "bindings", "routing"], var.activation_stage)
    error_message = "Use provision, bindings or routing activation stage."
  }
}
variable "environment" {
  type    = string
  default = "local"
  validation {
    # `local` and `ci` are Clockgrove's; any other name is a world repository's environment.
    condition     = contains(["local", "ci"], var.environment) || (length(var.environment) <= 31 && can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*$", var.environment)))
    error_message = "Use local, ci or a world environment name."
  }
}
variable "world" {
  type    = string
  default = ""
  validation {
    # The world's slug (scripts/world/repository.mjs); empty for Clockgrove's local and ci.
    condition     = var.world == "" || can(regex("^[a-z0-9]+(-[a-z0-9]+)*$", var.world))
    error_message = "Use the world's slug."
  }
}
locals {
  # Unique to the (world, environment) pair, as infra/environment-schema.ts checks every declared name:
  # `--` closes the slug and the environment name, which hold none, so no pair's names begin another's.
  # Each derived name is "${local.prefix}-<suffix>".
  prefix = var.world == "" ? "clockgrove-${var.environment}" : "clockgrove-${var.world}--${var.environment}-"
  config = jsondecode(file("${path.module}/../environments/${var.environment}.json"))
  cloud  = !contains(["local", "ci"], var.environment)
  count  = local.cloud ? 1 : 0
  queues = local.cloud ? merge(
    { for key, queue in local.config.resources.queues : key => queue.name },
    { for key, queue in local.config.resources.queues : "${key}-dlq" => queue.deadLetter }
  ) : {}
  # The one Neon API role, and the database roles it creates with SQL: every other declared role.
  api_roles = local.cloud ? { migrations = local.config.resources.database.roles.migrations } : {}
  restricted_roles = local.cloud ? {
    for key, name in local.config.resources.database.roles : key => name if key != "migrations"
  } : {}
  # Where R2 buckets are made: the nearest Cloudflare allows to the database's region, the same hint
  # as scripts/ci/media-desk-deploy.mjs, mediaDeskRegion.
  storage_hint = local.cloud ? { "aws-us-west-2" = "wnam" }[local.config.resources.database.region] : null
  # The optional media desk (docs/runbooks/media-desk-deploy.md) and its Worker's name.
  media_desk        = local.cloud && try(local.config.mediaDesk, null) != null
  media_desk_kept   = local.cloud && !local.media_desk && var.activation_stage != "routing"
  media_desk_worker = "${local.prefix}-media-desk"
  role_passwords = merge(
    { for key, role in neon_role.database : key => role.password },
    { for key, generated in random_password.database : key => generated.result },
  )
}
# Local and CI deliberately create no cloud resources; every world environment does.
resource "cloudflare_queue" "runtime" {
  for_each   = local.queues
  account_id = local.config.safeIds.cloudflareAccountId
  queue_name = each.value
  settings   = { message_retention_period = local.config.retention.queueSeconds }
}
resource "cloudflare_r2_bucket" "artifacts" {
  for_each   = local.cloud ? local.config.resources.buckets : {}
  account_id = local.config.safeIds.cloudflareAccountId
  name       = each.value
  # A new bucket is made beside the database. An existing one keeps where it was made: R2 never moves
  # one, and a changed hint would plan to delete it and its files.
  location = local.storage_hint
  lifecycle {
    ignore_changes = [location]
  }
}
# The world's and the desk's Ed25519 private keys, as 32-byte seeds; the deploy derives each JWK and
# hands it to its holder, and the other's public half beside it. Turning the desk off removes them.
resource "random_bytes" "media_desk" {
  for_each = local.media_desk || (local.media_desk_kept && var.media_desk_keys) ? toset(["world", "desk"]) : toset([])
  length   = 32
}
resource "cloudflare_r2_bucket_lifecycle" "retention" {
  for_each    = cloudflare_r2_bucket.artifacts
  account_id  = local.config.safeIds.cloudflareAccountId
  bucket_name = each.value.name
  rules = concat([{
    id         = "expire-artifacts"
    enabled    = true
    conditions = { prefix = "ephemeral/" }
    delete_objects_transition = {
      condition = { type = "Age", max_age = local.config.retention.artifactDays * 86400 }
    }
    }], each.key == "mediaDesk" ? [{
    # Held files go after a day even if the desk never runs again.
    id         = "expire-media-desk-hold"
    enabled    = true
    conditions = { prefix = "hold/" }
    delete_objects_transition = {
      condition = { type = "Age", max_age = 86400 }
    }
  }] : [])
}
resource "neon_project" "world" {
  count             = local.count
  name              = local.config.resources.database.project
  region_id         = local.config.resources.database.region
  pg_version        = 18
  history_retention = local.config.retention.databaseSeconds
  branch = {
    name      = local.config.resources.database.branch
    protected = false
    endpoint = {
      min_cu = local.config.budgets.databaseMinCu
      max_cu = local.config.budgets.databaseMaxCu
      # 0 = the plan's default (scale to zero after 5 minutes). Neon's Free plan refuses any
      # explicit value ("not permitted on this account"). Always-on (-1) needs a paid plan.
      suspend_timeout = 0
    }
  }
  lifecycle { prevent_destroy = true }
}
# Only the migration role is a Neon API role. Neon makes every role it creates through its API a
# member of neon_superuser, which reads and writes all data, and a non-superuser cannot revoke that
# (https://neon.com/docs/manage/roles). The restricted roles are therefore created with SQL by the
# migration role (scripts/database/deployment-grants.sql) from the passwords generated here. A
# state holding an API role for another key is outside the owned addresses, and the deploy's plan
# review refuses its deletion like every other.
resource "neon_role" "database" {
  for_each   = local.api_roles
  project_id = neon_project.world[0].id
  branch_id  = neon_project.world[0].branch.id
  name       = each.value
}
resource "random_password" "database" {
  for_each    = local.restricted_roles
  length      = 48
  special     = false
  min_lower   = 1
  min_upper   = 1
  min_numeric = 1
}
resource "neon_database" "world" {
  count      = local.count
  project_id = neon_project.world[0].id
  branch_id  = neon_project.world[0].branch.id
  name       = local.config.resources.database.database
  owner_name = neon_role.database["migrations"].name
  lifecycle { prevent_destroy = true }
}
resource "cloudflare_hyperdrive_config" "world" {
  count      = local.cloud && (var.preserve_bindings || var.activation_stage != "provision") ? 1 : 0
  account_id = local.config.safeIds.cloudflareAccountId
  name       = local.config.resources.hyperdrive
  origin = {
    database = neon_database.world[0].name
    host     = neon_project.world[0].branch.endpoint.host
    user     = local.config.resources.database.roles.runtime
    password = local.role_passwords["runtime"]
    port     = 5432
    scheme   = "postgresql"
  }
  # Journal reads must not acquire stale query-cache semantics.
  caching = { disabled = true }
}
resource "cloudflare_ai_gateway" "models" {
  count                      = local.count
  account_id                 = local.config.safeIds.cloudflareAccountId
  id                         = local.config.resources.aiGateway
  authentication             = true
  byok_only                  = true
  cache_invalidate_on_update = true
  cache_ttl                  = 0
  collect_logs               = false
  rate_limiting_interval     = 60
  rate_limiting_limit        = local.config.budgets.requestsPerMinute
  spend_limits = {
    enabled = true
    rules   = [{ limit = local.config.budgets.modelMonthlyUsd, limit_type = "cost", window = 2592000 }]
  }
}
resource "cloudflare_turnstile_widget" "public" {
  count      = local.count
  account_id = local.config.safeIds.cloudflareAccountId
  name       = local.config.resources.turnstile
  domains    = [local.config.domains.runtime]
  mode       = "managed"
}
resource "cloudflare_zero_trust_access_service_token" "operations" {
  count      = local.count
  account_id = local.config.safeIds.cloudflareAccountId
  name       = local.config.resources.serviceToken
  duration   = "8760h"
}
resource "cloudflare_dns_record" "runtime" {
  count   = local.cloud && (var.preserve_public_activation || var.activation_stage == "routing") ? 1 : 0
  zone_id = local.config.safeIds.cloudflareZoneId
  name    = local.config.domains.runtime
  type    = "CNAME"
  content = local.config.domains.dnsTarget
  ttl     = 1
  proxied = true
}
resource "cloudflare_workers_route" "runtime" {
  count   = local.cloud && (var.preserve_public_activation || var.activation_stage == "routing") ? 1 : 0
  zone_id = local.config.safeIds.cloudflareZoneId
  pattern = "${local.config.domains.runtime}/*"
  script  = local.config.resources.worker
}
# The desk answers under the world's own host; its Worker is published before the routing stage.
resource "cloudflare_workers_route" "media_desk" {
  count   = (local.media_desk && var.activation_stage == "routing") || ((local.media_desk || local.media_desk_kept) && var.preserve_media_desk_route) ? 1 : 0
  zone_id = local.config.safeIds.cloudflareZoneId
  pattern = "${local.config.domains.runtime}/media-desk/*"
  script  = local.media_desk_worker
}
# A world owns no zone-wide resources; its limits live in its Worker, and no ruleset is declared
# here. A state from before then still holds `cloudflare_ruleset.rate_limit[0]` and
# `cloudflare_ruleset.waf[0]`: the deploy excludes them from its provision and bindings plans, so
# they stay in force, and its routing plan, after the Worker carrying the limits is published,
# deletes them as resources no longer declared (`scripts/ci/deploy.mjs`, `applyStage`).
output "hyperdrive_id" {
  value = local.cloud && (var.preserve_bindings || var.activation_stage != "provision") ? cloudflare_hyperdrive_config.world[0].id : null
}

output "database_identity" {
  value = local.cloud ? {
    host     = neon_project.world[0].branch.endpoint.host
    database = neon_database.world[0].name
    roles    = local.config.resources.database.roles
  } : null
}

output "database_credentials" {
  sensitive = true
  value = local.cloud ? {
    project_id = neon_project.world[0].id
    branch_id  = neon_project.world[0].branch.id
    host       = neon_project.world[0].branch.endpoint.host
    database   = neon_database.world[0].name
    roles = { for key, name in local.config.resources.database.roles : key => {
      name     = name
      password = local.role_passwords[key]
    } }
  } : null
}

output "media_desk_seeds" {
  sensitive = true
  value     = { for key, seed in random_bytes.media_desk : key => seed.base64 }
}
