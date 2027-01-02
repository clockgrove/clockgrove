---
name: make-a-world
description: 'Use when someone wants to make, change or play a Clockgrove world, including “I want to make a world” or “Can we turn this picture into a place I can explore?”'
---

# Make a world

## Reach version 0

Start with what the person can try. Suggest a name, a place and a first action in their
words. Use the look named in their brief. If they leave the view open, suggest an
overhead view of one place because they can play it quickly. Make obvious
choices for them and invite changes. When a choice matters, suggest an answer and say why.
Keep engine details to yourself. For an existing world, [resume](#resume-or-change-a-world)
instead. For play through words, follow [text authoring](references/text.md) first because
it changes look consent. Choose how time passes and whether the world has any games.
Use `play_start` for private play. Skip the browser handoff.
For shops, trades, lessons, hidden hands, resident decisions, seeds, playtests or saved wins, read
[shops, lessons, secrets and checks](references/craft.md).

Read each thing's name in a sentence. If “You lit lantern” sounds wrong, keep the name
`lantern` and add `"article": "the"` to its visitor entity. Use `"proper": true` alone
when the name stands on its own, as with Marta, pebbles or water. Review any
`MISSING_ARTICLE` list from the pack check before handing over the world.

1. **Find the tools.** Use the harness file reader for setup, references and world files so
   no extra shell access is needed. In this skill and its references, resolve `<skill>` to
   the directory containing this file. Read `references/installed-tools.json`. Append
   arguments to each named tool's array, preserving boundaries. If missing, restore the
   skill installation because `clockgrove` is private to the package.
2. **Write the brief.** [Plan the play](#plan-runtime-capabilities) before writing
   `world-brief.yaml` from [the template](references/brief.yaml). Replace the name, pitch,
   player, actors, landmarks, look and quest. For connected places, list their names and
   descriptions in walking order under `places`. Use `quest: []` for open exploration. Keep coordinates within `view.size`. Use unique IDs, with `wakes`
   naming actors and `cues` and `path.reaches` naming landmarks. Repair field errors from
   `clockgrove brief check --brief <file>`.
3. **Choose a look.** Adapt [look.json](references/look.json) with a palette, perspective,
   texture, light and shapes from the brief. A paper garden might use flat lemon petals,
   mint leaves and crisp cut edges in daylight. A noir city might use angular black roofs,
   streaks of red neon and reflections in wet asphalt. For a picture, follow
   [private pictures](references/session.md#look-and-private-pictures) and measure colours
   locally with `assetgrove look sample --image <file>#use=local --segment none --json`.
   Copy its `look.tokens`. Preview with the preset named in `look.preset`. If the brief
   gives only a description, choose the closest preset and record it in the brief, such as
   `flat-cartoon-kids` for the paper garden or `dark-gritty-isometric` for the city.
   Use `assetgrove bible preview --look <file> --style-preset <preset> --json`.
   Put the defining details in the look file because the scaffold uses that file
   in preference to the brief’s preset.
4. **Build locally.** Check Node 24+, npm, Git, Git LFS and Chromium. Run
   `create-clockgrove --brief <file> --look <file> --dir <world-name> --author <name> --harness <claude-code|codex|copilot-cli>`
   If the author chose a preset alone, omit `--look <file>` so the scaffold uses that
   preset directly. Use the installer’s ID for Claude Code, Codex or Copilot respectively. Use their Git identity or suggest their display
   name for the local placeholder email. Leave out `--github` so the world stays private.
   The scaffold checks readiness offline, builds and replays the quest before committing.
   Address only `ready.now` blockers or actual failures because first play needs no account,
   key, optional download or money.
5. **Save the start.** In the new Git root run `node <skill>/scripts/session.mjs start`.
   If a picture informed the look, immediately run
   `node <skill>/scripts/session.mjs use pictures` so it won’t be offered again. Persist its local
   marks before any further image command. When supplied, keep the authored `look.json` and commit it with
   the record. For every edit, review the staged diff and commit only intended world files.
   Leave a clean tracked tree. Keep secrets, settings, personal terminal history and reference
   images out of Git because a backup may later share its history.
6. **Play.** Finish any planned declarations, then run `node .clockgrove/replay-world.mjs --serve`
   in the world. Keep it running and give the person the printed address and one thing to try.
   Use arrow keys overhead, or Left/Right and Enter/Space to interact side-on. Stop with Ctrl+C.
   Leave all six offer counts at zero because automated replay tells you nothing about their
   experience.

### A first session

“I want a little garden where I can help someone.” “I suggest Lantern Garden. One glowing
landmark gives you a way to guide the gardener to shelter.”

With the README's global install and Codex skill in a fresh workspace, the bundled brief
and look already fit. Sam chose that display name. Run from the workspace root.

```sh
skill="$PWD/.agents/skills/make-a-world"
node "$skill/scripts/capabilities.mjs" plan
assetgrove bible preview --look "$skill/references/look.json" --style-preset cozy-storybook --json
create-clockgrove --brief "$skill/references/brief.yaml" --look "$skill/references/look.json" --dir garden --author Sam --harness codex
cd garden
node "$skill/scripts/session.mjs" start
node -e 'require("node:fs").copyFileSync(process.argv[1], "look.json")' "$skill/references/look.json"
git add look.json .clockgrove/make-a-world.json
git diff --cached
git commit -m "Save the garden look and first session"
node .clockgrove/replay-world.mjs --serve
```

If it prints `http://127.0.0.1:53142/`, say “Open http://127.0.0.1:53142/ and use the
arrow keys to walk to the lantern.” The port can change on each run.

## Resume or change a world

Before advising or changing anything, read the [session record and rules](references/session.md),
saved play notes and [requests](references/requests.md). Run `node <skill>/scripts/session.mjs start` from the Git root.
Run `node <skill>/scripts/session.mjs begin-reply` before each subsequent reply
to clear the previous offer slot. Plan again
before revising play. For a program that resumes private worlds read [storytellers](references/storytellers.md).

## Plan runtime capabilities

Read the [runtime catalogue](references/capabilities.json).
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
play terms. For each `unsupported` entry, explain right away what they
can try instead. Keep both client roles as proposals in your plan. A scripted imitation
would mislead the player, so leave the feature out. For explicit asks follow
[capability requests](references/requests.md) once the world exists. An inference alone creates no request.
These IDs are separate from session offers and never authorize spending.

For each `declarations` entry, after scaffolding and before sharing the URL, or when editing
an existing world, satisfy its requirements and author its component in `pack/` using the
pinned SDK. Reuse existing declarations. Keep libraries out of pack data because clients simulate
and draw each frame. Only consequential outcomes with their causes go through typed world actions.
If a requirement or component is unavailable, report the gap and leave that feature out.
Check the resulting declarations against the plan, run `npm run check` in the world after
changes and commit the verified edits before claiming success.

## When the person asks for more

Use the [trigger table](references/session.md) to offer one relevant improvement. Notes
are free. In a test build F pauses play to download a note and Escape cancels. Ask for
the downloaded file so you can keep it with the world notes. For a multi-step change,
offer Pendulum after the current improvement. Its first Objective needs a published repo.

For a free ten-second look clip, keep the picture look file’s three light beds.
For example, give space `rim` a ten-second `"place:rim": "wind.wav"` in `sounds`.
If radio already has `"places": {"Rim": {"ambience": "wind"}}`, use that alone.
Map the standing sound’s description in `radio.sounds` with `{"A hum": "hum"}`.
Ship `{"wind":"wind.wav","hum":"hum.wav"}` as the media set with both recordings.
Check that the rim plays wind and adds “A hum from below” only when audible.
A place without its own bed uses the light. Clips call no model.

Only when they accept paid artwork or sound, follow [the paid steps](references/paid.md)
in order. Use Assetgrove’s skill and installed command help. A cue alone cannot play audio.
Never infer consent to publish, change developer settings or spend.
