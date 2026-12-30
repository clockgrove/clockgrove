# Hosted

A deployed world's Worker serves `/v1/private-games` with the same player routes and
answers as the local world. It handles these routes before the runtime's authentication.
Play needs no PostgreSQL. The Worker binds the world's
[personal-details](../personal-details.md#private-games) door for its private games from its own
environment, as for the shared world: the judge, gateway key, `PERSONAL_DETAILS` and signing secret.
A [guest](../../world-and-play.md#player) is no world member, so the judge's call is usage-admitted and settled in the world's
PostgreSQL as the world's system principal (`system:world:<worldId>`), with no persona.

A hosted game's [characters](characters.md) answer `talk` through the world's model gateway
(`MODEL_GATEWAY` and its key), with the local world's alias and bounds. Each call is
usage-admitted first, with source `private_character`, as the world's system principal in the
definition's first space: the world's mode, its world and player `model_call` budgets, then that
space's [admission hook](../usage.md#admission-hook). The call's calls and tokens are then
settled into the world's tallies, and it is recorded as feature `private-character` in the
world's model-call accounting. Without the gateway's key, models are off and the character
answers the pack's `unavailable` line (`off`); a refused admission answers it as `budget`, and an
admission that cannot be asked or a failed call as `failed`. Play goes on either way. A refused
admission, or one that never answered, releases its hold with no usage; a settlement that fails
is retried under the same call and, if it still fails, logged as
`private-character-settle-failed`. When the personal-details judge cannot judge a talk's topic
(its own call refused by a spent budget, failed or late), the character still answers: the turn
is journaled without the topic, with the pack's line as `budget` or `failed`, and no model is
asked.

A hosted game's referee rules free-text actions through the same gateway with the alias
`private.referee`. Each call is usage-admitted first with source `private_referee`, as the
world's system principal in the definition's first space, against the world's mode, its
owner-set world and player `model_call` budgets and the space's admission hook, then settled
into the world's tallies and recorded as feature `private-referee`. Without the gateway's key,
models are off and the action is refused `referee-off`; a refused admission refuses it
`referee-budget`, and an admission that cannot be asked or a failed call `referee-unavailable`.
The player reads each in plain words, no turn is spent, and named actions keep working. A
settlement that fails is retried under the same call and, if it still fails, logged as
`private-referee-settle-failed`.

Games live in a `PrivateGameDO` Durable Object with SQLite storage. It has the same tables
as the local store: `issuer`, `games`, `game_members`, `game_invitations`, `guest_passes`,
`ended_tokens`,
`game_calls`, `game_call_viewers`, `game_call_audit` and `read_audit`.
There is one per world and published definition, named by the sha256 of the definition's
bytes. Games persist across Worker restarts and redeploys of the same pack. An operator can
[move them nearer the database](../../runbooks/runtime.md#where-owners-run): every game and its records
go along, and requests wait meanwhile. A deploy whose
pack changes the definition starts a fresh game store. Living guests keep their credentials and keyed action receipts in the installation’s visitor object.
The local limits apply: 1,024 games, and 14 days of guest or 365 days of other inactivity.
Each store also keeps a Durable Object alarm at its next game's expiry, or its next
[file cleanup](media.md) if sooner, which deletes
expired games, their journals and calls on time. A store no request reaches any more, such
as a superseded definition's, still retires its games so.

A start without a credential returns a guest token as described in
[Start and resume](start-and-resume.md). The token is HS256 with issuer
`<RUNTIME_ORIGIN>/private-games` and audience `RUNTIME_ORIGIN`. Locally the issuer is
`urn:clockgrove:private-games` and the audience `clockgrove-local`. The installation keeps its random signing key and ended credentials in a separate SQLite object named `living-guests`. Locally the issuer has its own database per pack directory, pack id and seed. A token from one deployed
world is refused by another. The runtime's own trusted issuers accept a guest token only in a
world allowing shared or private guests, and then only as verified by the issuer
that signed it ([guest play](../mcp/guest-play.md)); elsewhere they never do.
The guest issuer's name is reserved: the environment schema refuses a trusted issuer named
`<RUNTIME_ORIGIN>/private-games`, and the Worker trusts none of that name but its own.
A caller with a token from one of the world's `TRUSTED_ISSUERS` plays as that visitor.

`/v1/private-games/guest` issues guest identities. A token alone grants no town access. `POST` with no credential returns
201 `{token, scope}`, `scope` the `{tenantId, worldId, timelineId, spaceId}` of the world's shared
space; `GET` with `Authorization: Bearer <guest token>` returns `{issuer, subject, audience,
issuedAt, expiresAt, scope}` (times in ms), or 401 `invalid-token`. A world allowing neither answers both with 403 `{error: "guests-not-shared", reason: "This world does
not let guests join its shared space."}`.

Owner-only routes are not served hosted. These answer 501 `{"error":"owner-route-not-hosted"}`:

- the list, `GET /v1/private-games`;
- `GET /v1/private-games/{gameId}/costs` and `GET /v1/private-games/{gameId}/calls`;
- `POST /v1/private-games/{gameId}/copy`.

The runtime's own routes have no private-game share hosted: `POST /v1/runtime/runs/inspect`
answers a `private:` run ID as the runtime answers any run it does not hold, and
`POST /v1/runtime/model-costs/query` counts the engine's calls only.

A world without the `PRIVATE_GAME_DO` binding or whose Worker names no definition answers
every private-games route 404 `{"error":"private-games-not-served"}`.

At deploy, a pack that declares a visitor policy publishes its game definition to the
world's assets bucket. The definition holds the genesis birth state, the parsed visitor
policy and the validated spaces as canonical JSON. Its key is `private-games/<sha256>.json`,
and the deploy sets the Worker version's `PRIVATE_GAME_DEFINITION` variable to that sha256.
A pack without a visitor policy publishes nothing and leaves the variable unset. A published
object never changes and is never deleted, so the game activates with its Worker version: a
failed Worker publication leaves the live version serving what it served, and a rollback
restores the earlier version's game. The Worker checks the bytes against the digest and
names the Durable Object by it. [Deploy files](deploy-files.md) gives the binding, migration and deploy phases a world
repository needs.

Each world's rate limit counts requests per source IP. A program that relays many
players from one IP, such as a storyteller's, shares one budget. Raise the world's
`budgets.requestsPerMinute` for it.
