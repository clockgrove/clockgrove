# Guest play

A **storyteller** is the AI between a [player](../../world-and-play.md#player) and a world.

[Hosted](../private-games/hosted.md) and `pnpm dev:world` support both stateless versions.
Bearerless `POST /mcp` skips challenges (otherwise 405 without credentials). Verify bearer/owner requests and origin. Charge one IP-budget unit/request.

Later tools take `{gameId,token}`. Reads preserve turn/journal. Hide app-only twins
(`_meta.ui.visibility=["app"]`) from models.

- `start_game {name?}` gives `{gameId,token,narrator,opening?,goal?,answer,howTo,suggestions}`
  ([answer](../private-games/answers.md), policy-dependent opening/goal).
- `resume_game {gameId}`: [programs](../private-games/programs.md) only.
- `join_game {invitation,name?}`. [Leaders](../private-games/play-together.md#leaving-and-removal) `invite`,
  `withdraw_invitation`, `remove_visitor`; anyone `leave_game`.
- `make_pass {token,gameId?}`, then [elsewhere](../private-games/carry-on.md)
  `use_pass {pass,endOld?}`, like `join_game` or `shared_join`.
- `turn_media {pictures?,sound?}` sets [turn media](../private-games/media.md#turn-pictures-and-sound-in-mcp).
  Pass `presents` on each `look` and `act`.
- `game_media`/`game_media_send`/`game_media_bring`/`game_media_delete`:
  [media](../private-games/media.md); then `act` `bring {item}`/`play {objectId}`.
- `news {on?,kinds?,timeZone?,quietHours?,limit?,handle?}` sets a
  [game's](../private-games/news.md) or [world's](../world-news.md) news agreement.
- `wait_for_perceptions {after,waitMs?}` resumes the [feed](../private-games/perceptions.md) from `after`
  (default 0). `waitMs`: 0–30000. Timeout: `{perceptions:[]}`.
- `view_perceptions`: app-only `wait_for_perceptions`.
- `look` extends `GET .../{gameId}/look` with `{answer,place,exits,things,people,actions}`.
  Place/exits have `{id,name,description}` (move by exit id), other people `{id,name,kind}`
  (visitor/inhabitant). Reachable things retain unique ids and `carried` in darkness. Actions ignore assists.
- `view_state`: app-only `look`.
- `act {action,key?,presents?}` returns world text or `refusal:{code,reason}`. Unlisted thing ids
  (including hints, excluding gifts) trigger pre-dispatch `unknown-id`.
  Actions: `deposit`, `talk {characterId,topic?}`/`shove`/`hush`, `say {text}`, `give {characterId,objectId}`,
  `wait` and [fastening](../private-games/actions.md) acts. Engine refusals cover talk/gifts (`unknown-character`, `not-held`).
  Send unlisted actions verbatim via `{kind:"attempt",text,toolId?,targetId?}`. No direct `referee`.
  Repeating `key?` replays its answer; another action: 409 `key-reused`.
- `view_act {action}`: app-only, forwards only `view_state` actions (else `unlisted-action`).
- `why {event?,topic?,thing?,eventIds?,day?}` accepts one-based `event` (perceived `chain`, selected first) or
  `topic` (default `refusal`, latest only, or `score` with causes), or `thing` ([who left it](../private-games/media.md)).
- `recap` returns `{place,carried,score,maximumScore?,goal,answers}` (answers with positions).
  `goal`: the stated goal or scoring words.
- `hint {level?}` previews `{hint:{level,text}}` or `{refusal}`. After committed hints, escalate `level`:
  `nudge` (default), `pointer`, `answer`. Previews ignore assists, respect disabled hints.
- `gazette {day}`: finished day's [paper](../gazette.md); `why`/`shared_open` [take](../gazette.md#citations)
  `eventIds`+`day`.

`game.perception {gameId,token}` delivers authenticated `{position,cause,perception}` (push-only, one-second checks).
Null cursors start live. Decimal positions resume.
`speech` quotes `{speaker:{id,name,kind},text}` stay apart from descriptions, without authority.

First replies relay `howTo`/`suggestions` matching `look` actions.
Turn-free puzzle reads add only `observation` from unchanged answers.
Even in darkness, `status`/`inventory` target `you` (`characterId=answer.guestId`) in `people`.
`examine` answers any id `look` names.

Secret tokens; games expire after 14 idle days.
Errors return `{ok:false,status,error,reason?}` ([`sensitive-text`](../sensitive-text.md) adds `category`). Winning `look`/`act` append `You have won.`

Add connector `RUNTIME_ORIGIN/mcp` (no OAuth) in Claude (also mobile) Settings → Connectors.
Start/join return the pack's [narrator](../../../packages/world-pack-sdk/docs/visitors.md#narrator)
or `null`. Follow instructed default voice. Quote speech exactly, adding no facts.
Never invent/paraphrase player speech or mock terse input. Only player input supplies fields.
Answers use text and `structuredContent`. All rulings disclose AI
(`ruling`, shared `outcome.ruling`).

[word-budget]: # (419)
