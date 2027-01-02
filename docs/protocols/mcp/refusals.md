# Living refusals

For living `play_*` calls, check the tool error's `error` and, even on success,
the act's `outcome.status` and `outcome.code`. Check each sequence step for a nested `outcome.refusal.error` too. A [visitor command](../runtime-world-commands.md)
can return `refusal.code`. Keep the exact code and the world's `reason`, including when
the client marks an unfamiliar code with `unknownCode: true`.

If only the look failed (`unobserved`), keep the committed act and look again.
For a pending result, use its `retry` if supplied. If delivery is uncertain, preserve
the original request and key. Never repeat completed steps with fresh keys.

## Play and visitor commands

| Code | Meaning | What to do |
| --- | --- | --- |
| `absent` | Target is absent | Look for it nearby |
| `abuse` | Words held for the kind in the reason | Reword them or send the same request with the correction as `ticket` for moderator review only |
| `action-running` | An act with this key is underway | Repeat the same key and action for its answer |
| `action-unknown` | Act may have happened | Look first and follow the reason's same-key instructions |
| `admit-full` | Room invitation list is full | Select fewer invitees |
| `agreement-needed` | Undo affects other players | Wait for everyone affected to agree |
| `already-allowed` | Permission already granted | Use the existing permission |
| `already-asked` | A request is outstanding | Wait for the answer |
| `already-bound` | Wound already dressed | Check for other injuries |
| `already-here` | You already occupy another place here | Resume there or leave there first |
| `already-joined` | Account has already joined this world | Continue as the existing player |
| `already-known` | Lesson already learned | Use the knowledge or choose another lesson |
| `already-led` | Someone is leading them | Wait for release |
| `already-lifting` | Already involved in a lift | Finish or release that lift |
| `already-opened` | Target already open | Look inside |
| `already-playing` | Player already seated | Resume the existing seat |
| `already-shared` | Sharing already in effect | Use the shared space |
| `already-voted` | Vote already recorded | Wait for the result |
| `already-yours` | You already own it | Check your possessions |
| `anchored` | Object fixed in place | Choose something movable |
| `apart` | Parts to connect are apart | Bring them together |
| `authentication_refused` | Credential missing or rejected | Reconnect with a valid credential |
| `authorization_refused` | Caller lacks access | Use a permitted operation or request access |
| `barred` | A bar blocks opening | Remove the bar first |
| `board-changed` | Board changed during a choice | Read the current position and choose again |
| `broken` | Fastening broken | Repair it or use another |
| `broken-part` | Required part broken | Mend or replace the part |
| `budget_exceeded` | Decision budget exhausted | Use a listed action |
| `burned-away` | Target consumed by fire | Look for remaining materials |
| `busy` | Participant occupied | Wait for the current task to finish |
| `cannot-bar` | Object cannot brace the opening | Choose a rigid bar |
| `cannot-dress` | Material unsuitable for binding | Find a suitable dressing |
| `cannot-help` | Helper physically unable to assist | Ask another capable helper |
| `cannot-relocate` | Moving this target is restricted | Leave it in place |
| `claimed` | Someone holds the claim | Choose an unclaimed target |
| `confirm` | Act risks a fatal outcome | Explain the risk and ask before confirming |
| `confirm-fatal` | Fatal harm needs explicit consent | Confirm only if the player accepts that consequence |
| `confirmation-required` | Act needs confirmation | Show the warning and use the supplied confirmation only on assent |
| `cooldown` | Decision still stands | Wait until the stated world time |
| `cuts-passage` | Exclusion would block the only route | Leave the passage open |
| `declined` | Character declined the request or gift | Respect the answer |
| `does-not-fit` | Holder cannot accommodate the load | Choose a suitable holder |
| `ecology-bound` | An ecological limit applies | Reduce the impact or wait for recovery |
| `empty` | Holder has no contents | Fill it or choose another |
| `empty-pile` | No pieces remain | Find a fresh pile |
| `enough-asked` | Enough helpers have been asked | Wait for their replies |
| `entry-denied` | Destination restricts entry | Request admission or take another route |
| `exit-taken` | Exit name in use | Choose a distinct name |
| `fallow` | Plot has no crop | Plant first |
| `fastened` | Fastening prevents the act | Undo it first |
| `fastening-unchanged` | Fastening already in requested state | Check the current fastening |
| `full` | Capacity reached | Make space or choose another holder |
| `game-full` | No free seats | Wait for a vacancy or pick another game |
| `game-rule` | Move breaks a game rule | Check the reason and pick a legal move |
| `game-running` | Game already underway | Check the active game |
| `gift-refused` | Gift offer cannot be accepted | Check for a current offer |
| `group` | Target names a group | Choose an individual member |
| `growing` | Crop still maturing | Wait until harvest |
| `guarded` | A character guards the target | Ask for access |
| `guest-signed-in` | This person now plays signed in | Use the account that claimed the pass |
| `guests-not-shared` | World does not admit shared guests | Choose a world open to guests |
| `has-claim` | Intended holder already has a claim | Use the existing plot |
| `has-plot` | Grower already holds a plot | Tend that plot |
| `held` | Plot already allocated | Choose a vacant plot |
| `helpers-full` | No more helper slots | Review existing helpers |
| `hints-off` | Hints disabled | Continue from the visible clues |
| `inaccessible` | Contents cannot be reached | Gain access to the container |
| `invalid-action` | Act is malformed or unsupported | Choose a current action and match its fields |
| `invalid-crossing` | Carried objects cannot cross | Leave incompatible items behind |
| `invalid-departure` | Permanent departure conflicts with the request | Leave permanently only for yourself in a private world without stepping out |
| `invalid-helper` | Helper ineligible | Choose another local grower |
| `invalid-input` | Command input invalid | Check the command fields and types |
| `invalid-quantity` | Amount invalid | Choose a valid available quantity |
| `invalid-retry` | Retry does not match | Use the original retry value for its own request |
| `invalid-speech` | Speech violates length or content rules | Shorten or rephrase the line |
| `invalid-text` | Text fails field requirements | Check length and formatting |
| `invalid-token` | Play token rejected | Resume with the correct token for this world |
| `invalid-uses` | Unsupported plot permissions | Grant only clearing, harvesting, planting or watering |
| `invalid_output` | Decision could not be interpreted | Try a listed action |
| `invalid_tool_input` | Arguments fail tool validation | Match the advertised input schema |
| `invitation-refused` | Invitation rejected | Check the destination and request a current invitation |
| `key-reused` | Request key belongs to different input | Keep the original key for exact retries and use a fresh key for a new act |
| `know-how` | Knowledge required | Find the lesson named in the reason |
| `lasting-injury` | Injury has lasting effects | Check which activities remain possible |
| `light-unchanged` | Light already in requested state | Check illumination |
| `misplaced` | Item in the wrong position | Move it to the required site |
| `missing-physics` | Required physical properties missing | Choose an object with the needed properties |
| `missing-piece` | Required piece absent | Locate the missing piece |
| `missing-site` | No suitable building site | Choose a valid site |
| `missing-support` | Structure lacks support | Add support first |
| `missing-visitor` | Visitor absent | Check who is present |
| `mixed` | Holder contains another substance | Use an empty or compatible holder |
| `name-fixed` | Visitor name already set | Keep the existing name |
| `name-taken` | Name reserved or in use | Choose a clearly distinct name |
| `needs-piece` | Game requires pieces | Gather the listed pieces |
| `no-amounts` | No measurable supplies here | Find a supply you can portion |
| `no-change` | Requested state already holds | Read the current state |
| `no-commons` | World lacks commons | Choose an available local activity |
| `no-consent` | Consent missing | Wait for explicit agreement |
| `no-cover` | Target offers no cover | Find intact shelter |
| `no-day` | World keeps no hours | Specify a duration |
| `no-effect` | No supported effect fits the attempt | Choose a concrete listed action |
| `no-exit` | No such way out here | Read the local exits |
| `no-footing` | Ground unsuitable for a cart | Find firm ground |
| `no-harm` | Rules prevent bodily harm | Choose a safe action |
| `no-hint` | No hint available | Use the current clues |
| `no-know-how` | Mending skill missing | Learn the required repair |
| `no-lot` | All building lots used | Look for an existing room |
| `no-matter` | Target lacks physical material or mass | Choose a tangible object |
| `no-need` | Help or upkeep unnecessary | Proceed without it |
| `no-pile` | No suitable pile | Locate a pile of pieces |
| `no-player` | Playback equipment missing | Find a compatible player |
| `no-plot` | No suitable growing plot | Find an available plot |
| `no-question` | No open question | Check for a pending choice |
| `no-route` | No route reaches that destination | Choose a reachable destination |
| `no-saved-point` | No saved progress here | Save a point before returning to it |
| `no-seed` | Seeds missing | Obtain seed for this crop |
| `no-skill-test` | Move has no declared skill test | Play the move directly |
| `no-such-replacement` | Save replacement prompt expired | Check the current save before requesting replacement |
| `no-such-undo` | Undo request absent or superseded | Check for a current undo request |
| `no-tool` | Repair tool missing | Find a suitable tool |
| `no-trading` | Trade restricted | Check the local trade rules |
| `no-wake-frame` | Recovery has no wake time | Choose a different action |
| `no-way-out` | A player cannot leave with their belongings | Clear an exit first |
| `no-word` | No message has arrived | Wait for news |
| `no-wound` | No wound to bind | Check the patient's condition |
| `not-a-holder` | Source cannot hold contents | Pour from a container |
| `not-allowed` | Rules disallow that choice | Check permitted actions |
| `not-asked` | No current request for you | Check outstanding requests |
| `not-at-entry` | Recall requires the entry point | Return to the entry |
| `not-begun` | Game has yet to start | Start it or wait for the host |
| `not-broken` | Restoration requires a broken object | Check the object's condition |
| `not-builder` | Only builders may change places | Ask a builder |
| `not-carried` | Required object outside inventory | Pick it up |
| `not-claimable` | Target cannot be claimed | Find an eligible plot |
| `not-damaged` | Nothing needs mending | Save your materials |
| `not-empty` | Contents prevent the act | Empty it first |
| `not-fastened` | No fastening in place | Check what holds the object |
| `not-fatal` | Harm falls short of fatal | Check current health |
| `not-held` | Required possession missing | Check your inventory or hand |
| `not-here` | Target elsewhere | Locate it first |
| `not-holder` | Action reserved for the plot holder | Ask the current holder |
| `not-invited` | Invitation required | Request one from the host |
| `not-joined` | Visitor has yet to join | Join before acting |
| `not-known` | Subject unfamiliar | Discover or learn it first |
| `not-led` | You are not leading this character | Check who leads them |
| `not-light` | Object cannot light the way | Choose a light source |
| `not-lost` | Nothing recoverable by that name | Check what went missing |
| `not-maker` | Only the maker may do that | Ask the maker |
| `not-media` | Target is not a media item | Choose a photo, recording or film |
| `not-open` | Target closed | Open it first |
| `not-ordering` | Game outside its order phase | Wait for orders to open |
| `not-owner` | Action requires ownership or host rights | Ask the owner or starter |
| `not-playing` | You have no seat in this game | Join the game |
| `not-possible` | Act infeasible under current conditions | Use the reason to choose another approach |
| `not-present` | Character absent | Check the current company |
| `not-private` | Action requires a private world | Use it only in your private play |
| `not-ready` | Prerequisites still pending | Check participants and wait for readiness |
| `not-resident` | Residents only | Ask a resident |
| `not-source` | Target cannot supply water | Find an accessible well or barrel |
| `not-tired` | Rest unnecessary | Continue playing |
| `not-together` | No joint lift underway | Check who is lifting |
| `not-vessel` | Target cannot serve as a vessel | Choose a suitable vessel |
| `not-yours` | You lack control over this target | Use your own property or offer |
| `nothing-given` | You have nothing to withdraw this round | Submit your orders or choice for the open round |
| `nothing-rouses` | No wake event available | Specify how long to wait |
| `nothing-to-bar` | No opening to brace | Select a door or openable container |
| `nothing-to-learn` | No available lesson | Seek another source of knowledge |
| `nothing-to-treat` | Care unnecessary | Check who needs help |
| `nothing-to-undo` | No reversible act | Continue from the current state |
| `observation_failed` | Look failed | Look again and keep the original outcome |
| `occupied` | Target already in use | Wait or find a free one |
| `offers-full` | Open offer limit reached | Settle or withdraw an offer |
| `on-the-way` | Journey underway | Wait for arrival and look again |
| `one-is-enough` | No lift partner needed | Lift it alone |
| `operation_refused` | Runtime declined the operation | Check the reason, permissions and current state |
| `orders-invalid` | Orders fail game rules | Review and correct the set |
| `other-place` | Target in another place | Travel to that place |
| `other-room` | Target in another room | Enter that room |
| `out-of-reach` | Way too high | Ask for a leg up |
| `out-of-turn` | Another player has the turn | Wait for your turn |
| `overloaded` | Load exceeds capacity | Reduce the load |
| `owned` | Target has an owner | Ask the owner or find an unowned target |
| `owners-full` | Owner limit reached | Review existing ownership |
| `pass-refused` | Handoff pass rejected | Request a fresh pass |
| `personal-details` | Text held for personal details | Remove the details or follow the offered confirmation or correction process |
| `personal-details-unavailable` | Personal details review unavailable | Keep the text private and try later |
| `place_overloaded` | Place cannot handle the request now | Wait for `retryAfterSeconds` before trying again |
| `player-removed` | Membership revoked | Stop using that seat |
| `policy-denied` | Visitor policy prohibits the act | Choose an allowed action |
| `precondition-failed` | Required state missing | Check the reason and satisfy the prerequisite |
| `preview_step_budget` | Preview exceeded its simulation allowance | Preview a shorter interval |
| `private-pass` | Pass belongs to a private world | Use it as a guest |
| `proposal-open` | Another proposal pending | Resolve it first |
| `referee-budget` | World exhausted its free-form allowance | Use a named action |
| `referee-off` | Free-form decisions disabled, as they always are in a copy | Choose from the listed actions |
| `referee-paused` | World's mode, usage budget or admission hook stops free-form calls | Use a named action |
| `referee-unavailable` | Free-form decision unavailable | Use a named action or try later |
| `replace-saved-point` | Saving would overwrite progress | Ask first and use the returned undo ID to approve replacement |
| `request-unclear` | Intent or target ambiguous | Clarify the action and name the target |
| `retry-unavailable` | Retry cannot be resolved now | Keep the original handle and check progress before acting again |
| `revision-conflict` | Expected revision out of date | Read the current revision and reconsider the act |
| `room-limit` | Built room limit reached | Release a share or wait for the limit to change |
| `round-closed` | Round no longer accepts orders | Wait for the next round |
| `round-not-open` | No active round | Wait for the round to open |
| `runtime_unreachable` | Runtime gave no usable answer | Reconnect and check whether the act took effect |
| `same-exit` | Both exits identical | Choose distinct exits |
| `same-object` | Tool and target identical | Use a separate tool |
| `same-person` | Both roles name the same person | Choose someone else |
| `same-space` | Rooms identical | Choose a different destination |
| `scene-changed` | Scene changed during the attempt | Look again and choose from the new scene |
| `sealed` | Change would alter a fixed condition | Leave the sealed property intact |
| `sealed-round` | Round uses sealed orders | Follow the round's order procedure |
| `sensitive-text` | Text blocked by a safety check | Remove sensitive content |
| `shared-game` | Another player joined and restricted solo controls | Continue the shared game |
| `short` | Available stock insufficient | Check what remains and reduce the amount |
| `short-materials` | Required supplies missing | Gather the listed materials |
| `skill-not-yours` | Skill attempt would take another visitor's property | Use your own items |
| `space-only` | Person or object restricted to this room | Keep the act within the room |
| `spend-cap-reached` | Spending cap reached | Choose a named action |
| `stale` | Choice based on outdated information | Refresh the look and choose again |
| `stall-unavailable` | Stall cannot serve you now | Find an open stall |
| `start-unavailable` | Requested start unavailable | Check the available starts |
| `state-condition` | State blocks this change | Meet the condition in the reason |
| `stays` | Character stays put | Act where they are |
| `table-play` | Table rules restrict this move | Choose an offered table move |
| `taken-back` | Act already withdrawn | Check the latest record |
| `talk-unanswered` | No answer to the conversation | Wait or speak to someone available |
| `target-unreachable` | Target beyond reach | Get closer or clear the obstruction |
| `target-unsupported` | Target lacks a required capability | Choose a compatible target |
| `terms` | Participation requirements unmet | Follow the reason or wait for the next proposal |
| `time-runs-on` | World time advances by itself | Let time pass |
| `tired` | Too little energy | Rest before acting |
| `token-needed` | Play token missing | Supply the token returned on entry |
| `too-dark` | Insufficient light | Light a familiar carried light |
| `too-far` | Target too distant | Move nearer |
| `too-heavy-for-way` | Way cannot support this weight | Reduce weight or take a stronger route |
| `too-laden` | Load prevents passage | Put down some items |
| `too-long` | Requested duration or length exceeds the limit | Shorten the request |
| `too-many` | Quantity limit reached | Reduce the count |
| `too-many-orders` | Too many outstanding orders | Wait for an order to finish |
| `too-many-uses` | Tool use limit reached | Choose another tool |
| `too-much` | Weight exceeds carrying capacity | Carry less |
| `too-wide` | Load too wide for the way | Take a wider route |
| `tool-unreachable` | Tool beyond reach | Fetch the tool |
| `tool-unsupported` | Tool lacks the required capability | Choose a suitable tool |
| `turn-limit` | Active turn limit reached | Undo or start over if offered |
| `turn-too-short` | Orders exceed the round duration | Choose shorter orders |
| `unavailable` | Requested object or decision unavailable | Check local choices or try a named action |
| `undo-declined` | Undo rejected | Continue with the act in effect |
| `unknown-character` | Character unrecognized | Check visible characters |
| `unknown-exit` | Exit unrecognized | Use a listed exit |
| `unknown-game` | Game unrecognized | Check available games |
| `unknown-id` | Identifier unrecognized | Use the ID from the latest answer |
| `unknown-kind` | Kind unrecognized | Choose a supported kind |
| `unknown-object` | Object unrecognized | Use an object in the current look |
| `unknown-offer` | Offer unrecognized | Check current offers |
| `unknown-option` | Option unrecognized | Select a listed option |
| `unknown-party` | Counterparty unavailable or unknown | Check eligible participants |
| `unknown-player` | No single player matches | Give a player name or id |
| `unknown-plot` | Plot unrecognized | Check local plots |
| `unknown-proposal` | Proposal unrecognized | Read the open proposal |
| `unknown-recipe` | Recipe unrecognized | Choose a known recipe |
| `unknown-setting` | Setting unrecognized | Check available settings |
| `unknown-skill-result` | Invalid skill outcome | Report the actual result as good, fair or poor |
| `unknown-space` | Space unrecognized | Check the available rooms |
| `unknown-target` | Target unrecognized | Identify a visible target |
| `unknown-time` | Time unrecognized | Use HH:MM or a named time |
| `unknown-use` | Use unrecognized | Check the object's available uses |
| `unlisted-action` | Action absent from the current choices | Copy a current listed action |
| `unplayable` | Media cannot be shown or played | Choose an available photo or recording |
| `unreachable` | Access blocked | Find an accessible approach |
| `unsteady` | Way needs steadying | Ask someone to steady it |
| `unusable` | Object condition prevents use | Mend or replace it |
| `unwilling` | Participant unwilling | Respect the refusal |
| `upholds` | Burning would violate protection or remove support | Leave the support intact |
| `will-not-climb` | Companion refuses the climb | Find another way |
| `won` | Victory ended play | Review the result |
| `world-full` | World has no capacity for that addition | Wait for space |
| `world-goes-on` | Ongoing shared time prevents reversal | Continue from the current state |
| `world-over` | World has ended | Read the ending or choose another world |
| `world_command_conflict` | Command conflicts with recorded state | Check the receipt and current state before resubmitting |
| `world_mode_refused` | World mode prevents the operation | Check the current mode and allowed actions |
| `would-fall` | Act risks collapse | Check what depends on the support before proceeding |
| `writing-refused` | Writing restricted | Choose a permitted surface or text |
| `writing-unknown` | Writing may have succeeded | Repeat the same writing with the same key |
| `wrong-material` | Material unsuitable for repair | Match the object's material |
| `wrong-placement` | Object absent from the specified position | Check its current location |

## Request and service errors

A tool can also pass through an HTTP error or report `http-<status>` when no named
error arrived. Check the status and any retry hint before trying again.

| Code | Meaning | What to do |
| --- | --- | --- |
| `carry-on-takes-no-credential` | The transfer included an Authorization header | Remove the header and send the pass alone with optional `endOld` |
| `change-refused` | Restart or surrender confirmation no longer applies | Ask for a fresh prompt before confirming |
| `changesets_unavailable_until_wave_7` | The connector cannot prepare or apply changesets | Leave the world unchanged and wait for changeset support |
| `command_id_reused` | Command ID already bound to different input | Use a new ID for a new command |
| `command_rate_limited` | Command allowance exhausted | Wait before submitting more commands |
| `command_refused` | Runtime rejected the command | Check input and current state |
| `command_unavailable` | Command service unavailable | Check the receipt before retrying |
| `connection_refused` | Webhook destination refused or unreachable | Check the allowed origin and HTTPS endpoint |
| `conversation_muted` | The operator muted the resident or conversation | Show the reason and wait for the operator to lift the mute before trying that conversation again |
| `conversation_not_active` | The resident has died and cannot start this conversation (409) | Look again and choose another resident who offers Talk |
| `conversation_unavailable` | The runtime lacks a service needed for guest talk (503) | Ask the operator to restore talk, then retry with the same `messageId` |
| `database_unavailable` | Durable store unreachable | Wait for recovery and preserve the original request |
| `day_not_finished` | Edition day still open | Choose a completed day |
| `durable_state_corrupt` | Stored state failed validation | Stop and report the failure to the operator |
| `file_not_last` | The file arrived before the end of the tool arguments | Send identity, destination, kind and all other fields before the file |
| `file_refused` | The connector stopped the upload without a more specific error | Check the size limit and file encoding, then check upload status before retrying |
| `forbidden` | The event subscription cannot access the visitor or stream (−32024) | Check membership and reconnect with the current visitor credential |
| `gazette-unavailable` | Paper unavailable | Try reading later |
| `guests_unavailable` | Guest admission service unavailable | Try joining later |
| `https_required` | The endpoint refused an insecure request | Use the runtime’s HTTPS address |
| `inspection_failed` | The runtime failed while inspecting the world or handling a media request (500) | Check upload status before repeating a write. Retry reads later and report persistent failures to the operator |
| `inspection_rate_limited` | The run inspector's hourly limit is reached for this world's tenant | Wait before inspecting again. Followed events have their own allowance |
| `inspector_unavailable` | The runtime could not record the inspection | Check the result before retrying and ask the operator to restore the inspection service |
| `invalid-body` | Guest endpoint could not decode the body | Send a valid JSON object |
| `invalid-call` | The optional `Clockgrove-Call` header failed validation | Omit it on carry-on or correct the encoded call details |
| `invalid-destination` | The destination token is invalid for this member | Select the world again as the signed-in player and use the returned token |
| `invalidParams` | The event request or cursor is invalid (−32602) | Check the subscription arguments and use the cursor from this stream |
| `invalid_file` | File input invalid | Check the file and upload fields |
| `invalid_guest_join_request` | Join fields or scope invalid | Use the scope issued for this visitor |
| `invalid_inspection_request` | Read request malformed | Check the selector and scope |
| `invalid_request_body` | MCP body malformed | Send a valid UTF-8 JSON request |
| `invalid_request` | Malformed request | Check the method, fields and body encoding |
| `invalid_world_command` | Runtime command malformed | Check the envelope and payload |
| `key-used` | Start key already used for another world configuration | Resume the original or use a fresh key for a new start |
| `mcp_admission_unavailable` | Request capacity could not be checked | Try later |
| `mcp_rate_limited` | MCP call allowance exhausted | Pause calls and respect the retry hint |
| `mcp_request_refused` | MCP exchange rejected | Check the JSON-RPC method and parameters |
| `mcp_unavailable` | MCP endpoint unavailable | Check the configured runtime origin |
| `media_appeal_not_found` | No accessible appeal for this token | Use the token from this sender's refusal |
| `media_consent_needed` | The player has yet to agree to the current upload notice | Show the latest notice and submit its version only with the player’s agreement |
| `media_file_missing` | Upload has no file body | Send the selected file as the body |
| `media_file_refused` | This viewer cannot fetch the bytes | Use the available description |
| `media_item_not_found` | No matching item available | Refresh the sender's list |
| `media_not_allowed` | This world does not accept that kind of file | Check the world’s media rules and choose an allowed kind |
| `media_not_opened` | Item unavailable to open | Check the current look before requesting it |
| `media_notice_changed` | The consent notice changed | Show it again and obtain agreement |
| `media_owner_refused` | Owner credential rejected | Check the media owner authorization |
| `media_player_limit` | The player has filled their allowance for this kind of file | Review existing uploads and free space before sending more |
| `media_player_muted` | A moderator has suspended the player’s uploads | Wait for the mute to end or contact a moderator |
| `media_still_checking` | Review still in progress | Wait for the result before erasing |
| `media_too_large` | File exceeds the limit for its kind | Choose a smaller file |
| `media_unavailable` | File service unavailable | Use the description and try later |
| `media_upload_not_found` | Upload unavailable to this sender | Check the upload ID and sender |
| `media_uploads_off` | World has uploads disabled | Use text or contact the owner |
| `media_world_limit` | The world has filled its allowance for this kind of file | Wait for space or ask the owner about capacity |
| `method-not-allowed` | Wrong guest HTTP method | Use the method for the route |
| `method_refused` | Unsupported MCP method | Use a supported POST exchange |
| `news-refused` | News preferences conflict with delivery rules | Correct the field named by the reason |
| `no-notebook` | This world offers no player notebook | Skip notebook calls here and use the player’s current look |
| `no_day_length` | World has no calendar days | Use recent observations instead of a daily edition |
| `not-a-guest` | A signed-in player requested a guest pass | Sign in to the other app with the same account |
| `not-watching` | Only watchers leave this way | Check your role and use its leave option |
| `not_a_visitor` | Signed-in identity lacks visitor membership | Join with an eligible account |
| `not_found` | Requested resource absent | Check the endpoint and identifier |
| `one-person` | World limited to solo play | Choose a world that admits others |
| `operation_rate_limited` | Operation allowance reached | Wait before calling again |
| `operation_unavailable` | Operation service unavailable | Check the operation's state before retrying |
| `origin_refused` | Browser origin rejected | Use a configured client origin |
| `owner_mailbox_expired` | Request expired in the owner queue | Wait for the retry hint and reuse the exact request |
| `owner_mailbox_full` | Owner queue full | Back off and preserve the request |
| `owner_mailbox_timeout` | Owner result did not arrive in time | Check the outcome and retain the request ID |
| `owner_unavailable` | World owner unavailable | Retry the original request after the indicated delay |
| `pack-changed` | Original world pack unavailable | Check which starts remain available |
| `principal_rate_limited` | The guest reached the hourly turn limit under a warning or rate limit | Pause and let the guest try again when capacity returns |
| `principal_suspended` | The operator suspended the guest from talking with residents | Stop sending turns until the operator lifts the suspension |
| `principal_warned` | The operator warned the guest and the resident did not answer this turn | Show the warning and let the guest revise their wording in a new turn. Retrying this turn repeats the warning |
| `guest-definition-mismatch` | Published definition failed verification | Have the operator verify the deployed pack |
| `guests-not-served` | Guest definition unavailable on this deployment | Check the deployment and whether it serves guests |
| `rate_limited` | The caller has exhausted the request allowance | Wait for the interval in `Retry-After` before sending more requests |
| `read_rate_limited` | Read allowance reached | Space out reads |
| `read_refused` | Read rejected | Check scope and selection |
| `read_unavailable` | Read service unavailable | Repeat the read later |
| `removal-refused` | Caller cannot remove this player | Check the roster and ask the leader |
| `request-too-large` | Guest HTTP body too large | Reduce the body |
| `request_too_large` | Runtime or MCP envelope too large | Reduce the envelope |
| `resourceExhausted` | The event request hit a service limit (−32025) | Pause requests and reuse an existing subscription where possible |
| `safety_claim_missing` | A free-text safety rule rejected the caller (403). The response names the `rule` and missing `claim` | Ask the issuer to verify eligibility and renew the credential with the required claim before resubmitting |
| `safety_rules_invalid` | The world cannot apply its configured free-text safety rules (503) | Ask the operator to correct `SAFETY_RULES` before retrying |
| `selection_unavailable` | The requested entity cannot be selected in the current view (409) | Look again and choose a target available to this player |
| `space_not_found` | Space cannot be located | Check the world and space IDs |
| `talk_unavailable` | The selected entity has no conversation mode (409) | Choose a resident who offers Talk |
| `time-not-offered` | Requested clock mode unavailable | Omit the time option |
| `timeout` | Webhook deadline elapsed | Check that the receiver answers promptly |
| `turn_interrupted` | Guest talk stopped before the turn finished (503) | Retry the same request with the original `messageId` to resume without repeating speech |
| `untrusted-host` | World does not trust the caller | Use the world's trusted host |
| `visitor-absent` | Visitor has no current presence | Rejoin before asking about a thing |
| `world-gone` | The private world this token plays in has expired or been lost | Start a new world without this token |
| `world-left` | Start key points to a world permanently left | Request a new invitation or start anew with a fresh key |
| `world-limit-reached` | Personal world allowance full | Resume an existing world |
| `world-start-rule-unset` | Operator has yet to configure the world limit | Ask the operator to set it |
| `world_catching_up` | World still advancing | Use the returned retry handle or look again |
| `world_command_failed` | Command result uncertain | Check the original receipt before retrying |
| `world_continuation_pending` | Earlier world work still pending | Wait for it to finish |
| `world_not_ready` | World has yet to become available | Check the world selection and try later |

## Upload outcomes

Even when the request succeeds, check `upload.state`. For `refused` or `unchecked`,
read `upload.outcome` below and show the player the returned `reason`. Keep the
upload ID for status checks.

| Code | Meaning | What to do |
| --- | --- | --- |
| `bad-language` | The words violate the world’s language rules | Choose a file with permitted language |
| `bank-card` | A bank card is visible | Choose a photo without financial details |
| `budget` | The world has exhausted its file budget | Continue without the upload or ask the owner about the budget |
| `busy` | Too many files are being checked | Wait before trying again |
| `checks-off` | This world isn't checking new files right now | Nothing was kept. Try again later |
| `check-failed` | The file check failed | Try again later or use another file |
| `child` | The world disallows photos showing children | Choose another photo |
| `edited` | The recording could not be cleaned after editing | Save a fresh recording |
| `erased` | The player deleted the file | Stop polling for an item |
| `expired` | The check has yet to answer after its deadline | Check the upload again or delete it to prevent a late result |
| `hate` | The file contains hateful material | Choose another file |
| `id-document` | An identity document is visible | Choose a photo without personal documents |
| `no-words` | Speech could not be understood | Record clear speech in a quieter place |
| `not-accepted` | The photo failed review | Choose another photo or use the appeal token if supplied |
| `not-allowed` | The world stopped accepting this kind before saving the file | Check the current rules |
| `personal-text` | The photo shows readable personal details | Choose a photo without private text |
| `photos-off` | Photo checks are unavailable | Continue without a photo and try later |
| `player-limit` | The player’s allowance filled before the file was saved | Review earlier uploads and free space first |
| `player-muted` | A moderator muted the player before the file was saved | Wait until uploads are allowed again |
| `sexual-content` | The file shows or describes nudity or sexual content | Choose another file |
| `timeout` | The file check took too long | Check the upload status before trying again |
| `too-large` | The file exceeds the size limit | Use a smaller photo or shorter recording |
| `unreachable` | The checking service did not receive the complete file | Check connectivity and try later |
| `unsupported-type` | The format cannot be accepted | Select a supported photo or voice recording |
| `violence` | The world disallows the violence shown or described | Choose another file |
| `words` | The file’s words contain personal details | Choose a file without private information |
| `world-limit` | The world filled its allowance before the file was saved | Wait for space or contact the owner |
