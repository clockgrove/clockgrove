# Capability requests

Read this contract and `world-notes/requests.json` at every session start, alongside the offer
record. A missing notes file means no recorded asks. The active assistant alone runs the bundled
`scripts/requests.mjs` from the world's Git root; never hand-edit its record. Invoke it serially.
Every mutation is committed in that turn. These are the world's notes, not an upstream transcript.
There is one record per explicit ask, with a stable assistant-chosen id such as `r1`; reuse the id
when recovering an interrupted turn. There are no background polls, retries or automatic filing.
The record grows only when the person explicitly asks for another unavailable capability.

## An unavailable ask, in chat or a play note

Read new notes left while playing before deciding what to change. If a request cannot be done,
explain the closest available alternative in the person's terms, with a suggested answer and
reason. For example: “I suggest using a doorway for now, so you can move between the two places.”
Record the original ask, its source (chat or the local play-note path), that alternative, and a
capability-only summary. The summary describes the missing function without names, story, brief,
look, screenshots, locations, dialogue, reference images or any other content from the world.
Never copy a play note wholesale into that summary.

```sh
node <skill>/scripts/requests.mjs record r1 < <local-json-input>
```

The JSON input has `capability`, `note`, `alternative` and `source` strings. For example,
`capability` can be “Move between stacked floors using stairs”; the original private ask belongs
only in `note`. Repeating an identical id/input is safe; a changed ask needs its own id.
Say only, about the request's status: “I've noted that. I'll let you know when it's possible.”
Never explain Clockgrove's internals or ask the person to file an issue. Do not turn a request
acknowledgement into another optional feature offer.

## Publish, with one yes

During `publish`, after the world is published and its play notes have their own world-repository
issues, offer: “May I share just the missing capabilities so they can become possible? I suggest
yes; your world's content stays private.” This is one consent covering the currently listed asks,
not a separate yes per ask. Show only their capability summaries. If ignored or declined, do
nothing upstream and retain the asks locally. A later new ask is outside this consent.

After yes, use this harness's authenticated GitHub tools (or its authenticated GitHub CLI). The
person acts through their own identity, never a bot identity or a new credential requested in
chat. Process each unlinked approved ask in the foreground:

1. Read all pages of open issues in `clockgrove/clockgrove` with label `requested-by-worlds`.
   The harness's model compares the capability summary with those issues by meaning; no text
   similarity threshold or automatic matcher decides. Read likely matches before choosing.
2. If a match exists, add the person's `+1` reaction to that issue. Otherwise create an issue in
   `clockgrove/clockgrove` with native issue type `Feature` and labels `requested-by-worlds`
   and `P2`, its single priority because this is a nonurgent unavailable capability. Verify the
   native type and exactly one priority label after creation. Never change a matched existing
   issue's type or priority. The new issue's title and body describe only the missing capability.
   Do not attach the world URL, note URL, local id, story or source content.
   Before a repeat after interruption, inspect the person's reactions/issues to recover any
   successful operation whose response was lost; never blindly retry a create.
3. Find the world's own issue for the source note created by publish. For a chat ask, create its
   note issue in the world's private repository if absent. Add the canonical Clockgrove issue
   URL to that world's note issue, preserving its other contents. Use
   `node <skill>/scripts/requests.mjs prepare-link < <local-json-input>` with `upstream` and the
   fetched `issue` JSON (`html_url`, `body`). The helper checks the repository against publish's
   verified private receipt, `.git/clockgrove-publish.json`, and its publication ref. Never invent
   or edit that receipt; publish writes it after verifying the destination and pushing.
   For `method: body`, update the issue with the exact returned body; it inserts the link before
   the final feedback marker so publish can still recognize the note. For `method: comment`, the
   body has insufficient space under GitHub's 65,536-character limit: leave every original body
   byte unchanged and post the returned body as an issue comment instead. Recover any existing
   link/comment before repeating an interrupted operation. The upstream issue must not link back.
   Read back the updated issue or created comment through the API and verify its returned body
   contains the upstream URL; a write acknowledgement alone does not finish publication.
4. Only after both actions succeed, save their canonical URLs:
   `node <skill>/scripts/requests.mjs link r1 < <local-json-input>`, whose JSON has `worldIssue`
   and `upstream`, plus `receipt`: the read-back issue or comment API JSON (`html_url`, `body`).
   The helper requires the receipt to identify that world's issue or its issue comment and contain
   the upstream URL. It refuses unrelated owners/repositories without changing the record. Commit `world-notes/requests.json`. Already linked asks are never filed or
   reacted to again. An interrupted operation remains unlinked until reconciled against GitHub;
   local state alone must not be treated as evidence that a remote action failed.

Use the harness's existing API tools to list labelled issues, create issues, add issue reactions,
update issue bodies, and create/read issue comments. Do not invoke `create-clockgrove-world publish` recursively or grant new
access for this feature. If the person's current authentication lacks permission, keep their ask
noted and say publication could not finish; do not claim it was shared.

## Once when it becomes possible

At each later session start, fetch every linked Clockgrove issue. Feed its actual API issue JSON
(`html_url`, `state`, `state_reason`) to:

```sh
node <skill>/scripts/requests.mjs observe r1 < <local-issue-json>
```

Only `state: closed` with `state_reason: completed` produces a `notice`; open issues and
`not_planned` closures do not. In that same reply, tell the person once that the capability is
now possible, using the returned capability summary. Commit the resulting notified marker in
that turn. A repeated read, session, closure or reopen never repeats that notice. An unavailable
GitHub read leaves the record untouched; do not infer completion or ask the person to investigate.
The script checks that observations and links address the recorded issue; it does not perform
network calls or semantic matching. The agent must read real API responses, not fabricate them.
