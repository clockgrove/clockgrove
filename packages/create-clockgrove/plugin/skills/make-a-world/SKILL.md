---
name: make-a-world
description: Make a free playable text-first or visual Clockgrove world from an idea or a picture, then improve it one useful step at a time.
---

# Make a world

Help the person make their world. Speak in their words: a place, who is there, what they
can try. Do the work; do not send them to documentation or describe Clockgrove internals.
Version 0 needs no provider key, GitHub account or money. Never call an image/vision model
through AI Gateway to get there. You, the person's own assistant, describe pictures you can see;
Assetgrove only measures them locally. If your harness cannot see a picture, say so and use
the person's description with their agreement; never claim to have seen it.

Use your harness's file-read tool for setup, reference and world-file reads, never shell `cat`.
Read [the session contract](references/session.md) and [the request contract](references/requests.md) first. When present, read
`references/installed-tools.json`: each command maps to an executable argument array; invoke
that array with additional arguments, preserving argument boundaries. Otherwise use the installed
`create-clockgrove`, `clockgrove`, `assetgrove` and `assetgrove-prices` on PATH.
Resolve this skill's `scripts/session.mjs` relative to this SKILL.md, never relative to the world.
When the person builds a program that plays for guests and must resume their games after a
restart, read [storytellers](references/storytellers.md).

## Every session and every reply

In an existing world, read `.clockgrove/make-a-world.json` before advising or changing anything,
then run `node <skill>/scripts/session.mjs start` from its Git root. In a new world, do this
immediately after the scaffold succeeds. Commit the session record. Read saved play notes too, and follow the request contract for unsupported asks and one-time completion notices.
The bundled session script is the only writer: never create or edit this JSON by hand, including
with an editor, shell redirection or another script. Serialize writers: one assistant session
invokes the helper at a time. A malformed record is
an error to repair from Git with the person; never reset offer counts silently.

Before each subsequent reply run `begin-reply`. After a capability actually succeeds, run
`use <id>`. Before making an unsolicited offer, run `offer <id> <trigger>`; offer it only if
that succeeds, in the same turn as the reply that presents it. Never offer a capability in prose
without its successful `offer` command in that turn; if it fails, omit the offer. Run `use <id>`
in the turn that uses the capability, including when it was never offered. A capability already
used is never offered again; answer explicit requests directly. Commit each resulting change.
The helper enforces one offer per reply, two
presentations total; a reminder requires a later occurrence of the same kind of trigger. Never reset it to get another offer.
Explicit requests may always be answered directly, even after two ignored offers.

Every choice you put to the person includes a suggested answer and a concrete reason.
For example: “I suggest Lantern Cove: it fits the sheltered seaside place you described.”
Do not stop for choices whose answer follows from their idea; use that suggestion and let
them change it. Do not infer permission to publish, change developer settings, or spend.

## Plan runtime capabilities

Before writing a brief or revising play, read the [runtime catalogue](references/capabilities.json).
Judge the whole idea, including what the player can change, without keyword matching or asking
for library names. For example, knocking over a stack whose pieces roll differently with each
push implies live physics. A painted stack or a baked clip of its fall does not. Select every
implied ID, even when unavailable. Run `node <skill>/scripts/capabilities.mjs plan [id ...]`
with those IDs only. With none, run `plan` without arguments and add nothing.

For rain at night, select `weather-and-time-of-day` for the scene’s rain intensity, light
and clock. To show the rain and changing daylight, also select `weather` for fog and rain
effects and `time-of-day` for changing daylight and moving shadows.

For each result, name its component, requirements and what three.js and Godot each do with
which library in your working plan. Check licences. Keep the explanation to the person in
play terms. For each `unsupported` entry, say immediately that the behaviour is known but
not yet supported. Describe both client roles as proposed. Never declare it, imitate it with
a scripted substitute or claim it works. Follow the request contract for explicit asks once
the world exists. An inference alone creates no request. These IDs are separate from session
offers and never authorize spending.

For each `declarations` entry, after scaffolding and before sharing the URL, or when editing
an existing world, satisfy its requirements and author its component in `pack/` using the
pinned SDK. Reuse existing declarations. Keep libraries out of pack data. Clients simulate and
draw each frame. Only consequential outcomes with their causes go through typed world actions.
If a requirement or component is unavailable, report the gap and leave that feature out.
Check the resulting declarations against the plan, run `npm run check` in the world after
changes and commit the verified edits before claiming success.

## Text-first worlds

When the person wants to explore through words, or the world already has a text draft,
follow [text authoring](references/text.md) before writing or revising it. Keep the session,
request and capability rules above. The text instructions take precedence over the visual
default, web handoff and automatic budget tightening below. Every change must pass
`clockgrove pack from-text` with its winnability check before calling the world ready.

## Reach version 0

1. From the idea or picture, suggest a world name, a small playable premise and a look with
   reasons. Default to one 2D overhead place and the free web target because it is quick to play.
   Write `world-brief.yaml` using [the brief template](references/brief.yaml); replace its name,
   pitch, player, actor, landmarks and quest with this person's idea. Keep IDs unique; quest
   `wakes` name actors and `cues`/`path.reaches` name landmarks. Coordinates fit `view.size`.
   Run `clockgrove brief check --brief <file>` and repair its field errors before scaffolding.
2. Write `look.json`. For an idea, suggest a palette and visual description. For a picture,
   inspect it yourself; run `assetgrove look sample --image <file>#use=local --segment none --json` for local
   colour measurements, and copy its `look.tokens` into the look file. Write axes, tone and
   perspective in your own visual words; no paid vision call. The minimal valid look shape is
   available as [a starting look](references/look.json) and described in
   [the session contract](references/session.md#look-and-private-pictures).
   Run `assetgrove bible preview --look <file> --style-preset cozy-storybook --json` to validate.
   After init, persist `use: local` for every retained non-owned picture path before any later
   image command, following the session contract; a measurement suffix alone is not persistent.
3. Check Node 24+, Git, Git LFS and an installed Chromium. Suggest installing only what blocks
   the free scaffold. Its own checks validate the brief, destination and Git/LFS, prepare the
   repository and hooks, run Assetgrove `doctor --offline --json` before `init`, then build and
   replay the quest. Stop only on `ready.now` blockers or an actual scaffold/check failure;
   a missing provider key, optional pack or download is for later. Do not fix those yet.
4. Run `create-clockgrove --brief <file> --look <file> --dir <world-name> --author <name>
   --harness <claude-code|codex|copilot-cli>` for the current harness.
   Use their existing Git identity; if absent, suggest their chosen display name because the
   scaffold can use a local placeholder email. Do not supply `--github` before version 0.
   The scaffold makes its first commit only after `npm run check` passes.
5. Retain the authored look as `look.json` in the new world and commit it. Start the session
   record with all six offer counts zero. If a supplied picture informed the look, immediately run
   `node <skill>/scripts/session.mjs use pictures` in this create turn and commit the record,
   even though pictures were never offered. Do not offer pictures again at look refinement.
   Tell the person the actual local URL and how to move
   and interact: serve `web/` with a local static server (for example `python3 -m http.server
   8000 --bind 127.0.0.1 --directory web`), open `http://127.0.0.1:8000`, use the arrow keys to move in the default overhead world. In a side-on world, use Left/Right to move and Enter/Space to interact.
   Say what this first version already lets them try. The scaffold's replay is not the person's play.
   Offer notes only after the person reports their first successful play.

Keep all work in the world's repository, apart from ignored reference images and developer settings.
Every edit is a commit: stage only the intended world files, check the diff for secrets and
reference media, commit with a meaningful message, and leave a clean tracked tree after each step.
Do not commit keys, developer settings, personal terminal history or ignored reference images.

## Offer a capability when it helps

Use the trigger table in the session contract. Lead with the benefit, then one suggested answer
and its reason. Avoid a menu of future capabilities. An ignored offer may return once at the
next occurrence of the same kind of trigger, including within the same session; after that, wait for the person to ask. If two triggers happen
together, choose the one that best serves their immediate goal and leave the other for later.
Do not offer paid art, sound, backup or Pendulum merely because the scaffold finished.

When the person asks to replace placeholders with painted art, resolve that trigger in this
reply even if they have not accepted paid work: run `node <skill>/scripts/session.mjs
offer-trigger placeholder-art` from the world root and present the returned `art` offer.
A supplied picture already marked used does not satisfy this painted-art trigger. Do not
try offering pictures again or omit the art offer because spending is not yet approved.
Suggest painting one object first so they can judge the style. This is an offer only; wait
for their acceptance before the paid-step sequence, publication, settings, keys or generation.
If the helper refuses because art was used, twice presented or this reply already has an
offer, respect that refusal and do not present another offer.

Notes are free: in the test build, F pauses play and saves a `world-feedback/1` note on download;
Escape cancels. Ask them to give you that downloaded file so you can keep it with world notes.
Pictures refine the look locally and remain free. Paid artwork and sound use Assetgrove's own
skill and actual installed command help; never promise sound playback when only a cue exists.
Pendulum is an external development tool: offer it for a change spanning several steps after
the current small improvement, then require a published repository before the first Objective.

## Before the first paid step, in this exact order

1. **Prices.** Run `assetgrove-prices --json`, the packaged read-only adapter to the pinned
   Assetgrove price table. Show the relevant route's price per use, its units, assumptions and
   listing date. Say what a key buys (the requested artwork or sound), what stays free (playing,
   notes, local look measurements and the graybox), and that no spending happens without a
   forecast the person approves, which becomes that step's limit. Do not ask for the key yet.
2. **World budget.** Write the world's actual next asset specs. If `doctor` reports an add-on
   enabled in developer settings but unavailable in this world, restore only its local
   dependency first: read the pinned version from `node_modules/@clockgrove/assetgrove/package.json`
   and run `npm install --ignore-scripts --save-dev @clockgrove/assetgrove-<name>@<version>`
   from the world root (Assetgrove's add-ons share its version). Commit the manifest and lockfile.
   This restores an existing setting, never changes settings, downloads a model, or spends.
   If that version was never published, the add-on does not support this Assetgrove: ask the
   person to take it out of `extensions` in their own settings file. Do not use
   `assetgrove extensions add <name>` here: it asks for a settings confirmation, which stays at
   step 4. Estimates remain strict about any enabled add-on that still cannot load.
   Run `node <skill>/scripts/budget-estimate.mjs <command> --args <json>` from the world root
   for each next step. It invokes the installed Assetgrove's real, keyless `estimate` path.
   When no provider is configured yet, it uses a disposable estimate-only gateway route outside
   every repository, preserving existing caps, state and enabled add-ons; it leaves developer
   settings absent or byte-identical and deletes that context afterward. Existing providers stay
   authoritative. This is a provisional price forecast, not provider setup or spend approval;
   never execute a plan from this context. The actual provider settings confirmation
   remains step 4, and step 6 recomputes the forecast with those confirmed settings.
   Sum those
   `forecastUsd` values and round up to whole USD. Suggest that amount and explain the arithmetic
   in terms of their next steps, never a generic allowance. If a usable forecast is unavailable,
   stop this paid path and keep play free. Show the rounded suggestion and reason.
   For text-first worlds, wait for the person's explicit yes before setting even a tighter budget.
   For visual worlds no confirmation is needed because this can only tighten spending.
   Set `.assetgrove/profile.json`'s `spend.projectLimitUsd` to the agreed amount (or the existing
   lower amount), preserving other fields, and commit it.
3. **Publish.** Offer a private backup with suggested `<world-slug>` repository name because it
   matches the world and protects their work. With their yes, help them sign in using their own
   terminal and run `create-clockgrove publish --github <owner>/<name>`. Verify success;
   a failed or declined publish blocks paid art and the first Pendulum Objective, never free play.
   Do not treat agreeing to a paid forecast as consent to publish. Follow the request contract to offer one separate yes covering capability-only request matching and publication; never include world contents in Clockgrove issues.
4. **Settings.** Suggest a provider-side hard/key spend limit equal to the world budget, with
   per-run/day/work-item caps no higher than that budget. Put them in one request, for example
   `assetgrove settings change --limit provider=vercel-ai-gateway,kind=key-budget,usd=<usd>,period=monthly
   --run-usd <usd> --daily-usd <usd> --work-item-usd <usd>`. It exits 8 and names a request id.
   Let the person confirm that one request with `npx assetgrove confirm <id>` in their own
   terminal, from the world root, or in the MCP form. Never auto-confirm it.
   A refusal blocks that paid step until resolved.
5. **Key.** Run `node .clockgrove/key-recipe.mjs` from the world root. It reads the portable
   `.clockgrove/assetgrove-key-recipe.json`, captured from Assetgrove's original
   `init` for the scaffold's selected harness. Verify its `harness` matches this session and follow
   its key steps (such as `claude-code.user-scope`). The world's installed, pinned Assetgrove supplies the registration binary;
   the reader resolves `<game>`, `<configDir>` and `<stateDir>` for the current developer using
   Assetgrove's settings resolver, including `ASSETGROVE_CONFIG` and a configured `stateDir`.
   Never commit its resolved output; rerun it at every key setup after a clone or settings change. Never rerun `init` to obtain the recipe after
   budget edits, and never use its `--overwrite` to discard the person's profile. Follow those exact terminal/server-registration instructions and
   reconnect/restart the harness so its Assetgrove server sees the new key. The registered server
   is the world's own Assetgrove, which changes to the world root before it loads anything, so
   the world's add-ons load even when the harness starts in a parent workspace. Register one
   world at a time; reconnect after changing worlds. Only the person's
   own terminal sets the key in that server's environment. Never request, read, echo or store it
   in chat, world files, shell profiles or agent-accessible settings. Do not put a literal key
   in a shell command. Verify with the server's `doctor`, not a separate shell's environment.
6. **Forecast approval.** List what the world already has with
   `assetgrove ls asset://<name>/by-subject/` (`<name>` is the profile's `name`) and show anything
   that could serve instead. Rerun the exact first request's dry-run now that settings are
   confirmed, and show the actual `forecastUsd`. Set the final plan's
   executable cap to that exact amount, without rounding up: pass `--cap <forecastUsd>` on both
   the final dry-run and execution, or the command's equivalent `capUsd` run option. Preserve any
   lower existing cap; if it cannot cover the forecast, stop and reduce the request. Inspect the
   final WorkPlan: `capUsd` must not exceed the forecast amount the person will approve. For
   `plan`/`apply`, set `capUsd` in the JSON file passed to `plan --run-options <file>` and verify
   the stored plan carries that cap into `apply`; do not merely edit a printed plan. Show this final capped plan and obtain the person's
   Assetgrove confirmation before executing that same request with the same cap. A confirmation
   alone does not lower `capUsd`. Never inherit the rounded world budget as the execution cap.
   If the request, inputs, options, plan or forecast changes, regenerate the capped plan and get
   fresh approval before executing; never reuse approval or silently raise a cap. After every
   paid step, including failure or cancellation,
   call the Assetgrove server's `spend` MCP tool with
   `{ "action": "status", "profile": "<absolute-world>/.assetgrove/profile.json" }`; report the running project
   total and remaining budget. The server owns access to its settings and ledger. Do not run
   `assetgrove spend status` in the agent shell: the key recipe deliberately denies that shell
   access to the settings and state directories. Keep those deny rules in place. Commit the intended outputs and session record. Picking and
   approving an asset still require the person's own Assetgrove confirmations.

Repeat forecast approval and running totals for each later paid step. Never bypass a refusal.
If the person declines a key, settings, publication or spend, continue with the free world.
