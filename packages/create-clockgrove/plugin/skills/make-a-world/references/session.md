# Session contract

The world owns `.clockgrove/make-a-world.json`, committed alongside its brief. Read it at
every session start. Only the bundled `scripts/session.mjs` writes it, invoked serially by the
active assistant. Never hand-edit, fabricate or replace the record with another tool or script.
There are no background
tasks, timers or retries. A session start is an explicit foreground read. Git retains history;
the current record has six offers, not an ever-growing transcript. Keep personal notes in
world-local files; never put provider keys or reference bytes in this record.

`scripts/session.mjs` runs from the world's Git root:

```sh
node <skill>/scripts/session.mjs start
node <skill>/scripts/session.mjs begin-reply
node <skill>/scripts/session.mjs offer notes first-play
node <skill>/scripts/session.mjs use notes
node <skill>/scripts/session.mjs offer-trigger placeholder-art
node <skill>/scripts/session.mjs read
```

`start` creates a missing record or increments `session` and `reply`; `begin-reply` increments
`reply` and clears the offer slot. `read` does not write. `offer` records the presentation before
you give it: run it in the same turn as that reply, then deliver exactly that offer. Never
present an offer in prose without a successful matching `offer` command in that turn. If it
fails, omit the offer. A failed operation
writes nothing. `use` marks actual use, including when explicitly requested without an offer.
Run `use` in the turn that uses the capability. When a supplied picture informs the create
look, run `use pictures` immediately after `start`, before the create reply: `pictures.used`
becomes true while its presentation count remains zero. This applies even without a prior offer.
Never offer an already used capability at its trigger or as a reminder; answer explicit requests
directly instead. Commit mutations immediately; never call `start` to manufacture another reminder.

```json
{
  "format": "make-a-world/1",
  "session": 1,
  "reply": 1,
  "offeredThisReply": null,
  "offers": {
    "notes": {"presentations": 0, "used": false, "lastSession": null},
    "pictures": {"presentations": 0, "used": false, "lastSession": null},
    "art": {"presentations": 0, "used": false, "lastSession": null},
    "sound": {"presentations": 0, "used": false, "lastSession": null},
    "github": {"presentations": 0, "used": false, "lastSession": null},
    "pendulum": {"presentations": 0, "used": false, "lastSession": null}
  }
}
```

`offer-trigger <trigger>` resolves the trigger to its capability and records that offer using
the same bounds as `offer`. In particular, `offer-trigger placeholder-art` records `art` even
when `pictures.used` is already true and the person has not accepted paid work. Run it in the
placeholder-replacement reply, then present its returned offer without beginning paid setup.

An offer is ignored when the person moves on without using it. Each identity gets one initial
presentation and one reminder at the next occurrence of the same kind of trigger, even in the
same session; then no more unsolicited presentations. A used capability gets no reminder.
Explicit questions are always welcome.
The other trigger kinds also recur: another placeholder replacement, missing-sound request,
backup need or multi-step change can trigger the one reminder. Merely beginning another reply
or session does not trigger a reminder; wait for the person to move on and that kind of event
to happen again. The `first-play` argument names the play trigger kind, including later plays.
One reply may present at most one offer, including reminders. Name the benefit first:

| ID | Trigger argument | When it is relevant | Suggested answer and reason |
| --- | --- | --- | --- |
| notes | first-play | Person reports a successful play after version 0; first for the initial offer, later for its reminder | “Save a note while playing? I suggest yes, so we can keep the exact moment you want changed.” |
| pictures | look-refinement | A request to refine the look after play; first for the initial offer, later for its reminder | “A picture can help tune the colours. I suggest using it locally, so we can measure it without paying.” |
| art | placeholder-art | Person wants to replace a specific graybox/placeholder | “Paint this one object first? I suggest that small test before commissioning the whole scene.” |
| sound | silent-scene | Person asks for a sound or notices missing sound | “Try one sound candidate? I suggest the cue you just noticed, so you can judge it before more work.” |
| github | keep-backup | Person wants backup/sharing, or publication is needed for paid art | “Keep a private backup? I suggest the world's name for a private repository so it is easy to find.” |
| pendulum | multi-step-change | Requested change needs several coordinated coding steps | “Have Pendulum work through that change? I suggest one small Objective so you can review a playable result.” |

At scaffold completion all presentation counts stay zero, but `pictures.used` is true if a
supplied picture informed the look: replay success is not a person playing. A new
session alone is not a trigger. If backup is needed after you already used the current reply's
offer slot, explain the paid-step prerequisite and wait until the next reply to offer publication.

## Look and private pictures

A valid small `look.json` is below. Describe the image's perspective, texture, light and shapes
yourself; use actual `look sample` colour tokens when a picture is supplied. Unspecified axes
inherit the selected preset. `bible preview` validates without model calls.

```json
{
  "perspectiveDescription": "Overhead view with soft, rounded garden shapes",
  "tokens": {
    "palette": {
      "ink": {"$type": "color", "$value": {"colorSpace": "srgb", "components": [0.1, 0.15, 0.2]}}
    }
  }
}
```

When ownership is uncertain, treat a picture as not owned. Say: “I can see it and measure it
locally; it will never be sent to the image model.” Keep retained source images under ignored
`reference-images/`. Use `look sample --segment none` for every reference measurement so sampling never writes
mask or preview derivatives beside the source. Use the source suffix `#use=local` on every measurement and anchor input;
that suffix protects only the current command, not future reads of the retained file.

After init, mandatory for every retained non-owned source: add an entry to the project's
`.assetgrove/art-direction/BIBLE.md` front matter under `anchors.positive` with `path` pointing
to that exact source relative to the bible directory, `role: positive` and `use: local`.
For `reference-images/source.png` at the world root, the entry is:

```yaml
- path: ../../reference-images/source.png
  role: positive
  use: local
```

Preserve existing anchors and other bible fields. This is a local-use record, not permission to
send the image. Do not leave any retained original or duplicate without its own persistent
`use: local` path entry. If also using `assetgrove bible anchor add --bible
.assetgrove/art-direction/BIBLE.md --image <file>#use=local --role positive --json`, it writes only
once the person runs the confirm command it returns. Follow the
installed command's license requirements and inspect the resulting path: the copied anchor must
also retain `use: local`, in addition to the original's entry. A copy's mark does not protect the
original. Prefer retaining just the source with its direct entry to avoid unnecessary copies.

Validate with `assetgrove bible describe --bible .assetgrove/art-direction/BIBLE.md` and inspect
all retained paths and their `use: local` entries before proceeding. Add every image's exact path
to the world's `.gitignore` and verify `git check-ignore <path>` for each, including anchor copies
beside the bible; `reference-images/` alone does not cover those copies. Commit only safe bible
text metadata and ignore rules, never reference image bytes. Repeat these checks at session start
before later image commands. If a path is renamed or copied, mark its new path before use.

Run later Assetgrove commands from this world with its marked project bible loaded; marks are
scoped to the current project/loaded bible. Never send a retained reference from another project
or a command scope that does not load those marks. Keep `#use=local` on explicit image inputs
as well. Do not add these pictures to `styleReferences` or any provider input. Assetgrove enforces
the loaded local marks and refuses a provider send; never remove a mark to get past a refusal.

The local picture may guide your words and measured palette. It does not grant permission to
copy protected characters or to send the source to a provider. Original words and a local palette
remain usable for the free world.
