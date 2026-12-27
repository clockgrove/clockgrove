# Running a world's media desk

This guide is for a world's owner. It covers turning the [media desk](../../apps/media-desk/docs/media-desk.md) on in the world's own settings, what each part asks for, and how the world's normal deploy runs the desk. It also says where the desk lands, how to check, and how to turn it off. The desk is an optional part of Clockgrove: the world's deploy builds it from the Clockgrove commit the world pins, so the world copies no Clockgrove code and runs no second release. A world that doesn't turn the desk on deploys exactly what it did before.

## Turning it on

Turn the desk on in the world's environment, `deploy/environments/<environment>.json`, with a `mediaDesk` block naming the parts that are on:

```json
"mediaDesk": {
  "parts": ["pictures", "making"],
  "budgetMicrousd": 2000000,
  "making": {
    "painter": { "model": "openai/gpt-image-2.6-sunburst", "maxMicrousd": 50000 },
    "sound": { "model": "elevenlabs/eleven-text-to-sound-v3", "maxMicrousd": 50000 },
    "reader": { "maxMicrousd": 5000 }
  }
}
```

The three parts are turned on separately:

| Part | What it does | Settings | Deploy secrets | Bucket |
| --- | --- | --- | --- | --- |
| `pictures` | Draws pictures and mixes sounds from the world's answers. Costs nothing. | none | `MEDIA_DESK_OWNER_TOKEN` | no |
| `making` | Paints pictures, makes sounds and speaks radio plays through Vercel AI Gateway. | `budgetMicrousd`, `making` | `MEDIA_DESK_OWNER_TOKEN`, `MEDIA_DESK_STORE_ACCESS_KEY_ID`, `MEDIA_DESK_STORE_SECRET_ACCESS_KEY`, `MEDIA_DESK_AI_GATEWAY_API_KEY` | yes |
| `uploads` | Takes players' photos and recordings, and checks each one. | `budgetMicrousd`, `uploads` | as `making`, and `MEDIA_DESK_AWS_ACCESS_KEY_ID`, `MEDIA_DESK_AWS_SECRET_ACCESS_KEY`, `MEDIA_DESK_ANTHROPIC_API_KEY`, `MEDIA_DESK_OPENAI_API_KEY` | yes |

Drawn pictures alone need no AI provider, no image check, no bucket and no budget. A part that is off answers `503 { "error": "media-part-off", "part" }` on its routes and loads none of its providers.

- **The budget.** `budgetMicrousd` is what `making` and `uploads` may spend, in millionths of a US dollar. There is no default: a world with either part on and no budget doesn't deploy. With only `pictures` on, a budget is refused, because pictures spend nothing. Once the budget is spent, the desk answers `402 media-budget-spent` and the world plays on in words.
- **`making`** takes the painter's and the sound maker's models and the most each may spend on one item. All three are required, with a `maxMicrousd` each. Only the reader's `model` may be left out: it is then `google/gemini-3-flash`. The reader can never be the painter's model, so a world that paints with `google/gemini-3-flash` names another reader. For radio plays, add `speech` and `check` together, each with the `maxMicrousd` it may spend on one line (`check` at least 544, `speech` enough for the dearest voice the look file names); they use the same gateway key, and need the `radio` block of the world's look file (below). The keys are in [the desk's settings](../../apps/media-desk/docs/media-desk.md#running-the-desk).
- **`uploads`** takes every one of its checks: `rekognitionRegion` (the AWS region of the image check: choose the database's, `us-west-2`), `describeModel` and `describePrice` (`{ "inputMicrousdPerToken", "outputMicrousdPerToken" }`), `transcribeModel` and `transcribeBilling` (`{ "kind": "duration", "microusdPerMinute" }` or `{ "kind": "tokens", "inputMicrousdPerToken", "outputMicrousdPerToken" }`), and `judgeModel` and `judgePriceUsdPerMtok` (`{ "input", "output" }`). No check can be left out by leaving out its key: uploads don't deploy, and the desk doesn't start, without all of them. The desk ships without a matcher, so photos are off by default. Only for a world you run yourself, set `mediaDesk.uploads.allowUnmatchedPhotos` to `true` (`MEDIA_DESK_ALLOW_UNMATCHED_PHOTOS=true` locally) to accept photos without one. Known illegal images are not matched. If you learn of one, you must report it. In the US, use [NCMEC’s CyberTipline](https://report.cybertip.org/). All other checks still run. A connected matcher always runs first.
- **The world's look file and sounds.** The deploy gives the desk the world repository's `picture/` directory when it holds a `look.json`, and with `making` on its `sounds/` directory when it holds a `set.json`, the owner's own [sound set](../../apps/media-desk/docs/media-desk.md#the-ready-made-set). Neither is a setting: a world without them gets the plain map and the ready-made sounds. The voices of its radio plays are the look file's [`radio`](../../apps/media-desk/docs/media-desk.md#the-look-files-radio), so `speech` without it is refused. Every file there goes into the image, so the deploy refuses a symbolic link in them.
- **The author's photos, recordings and films.** The deploy gives the desk the files the pack's things name in `media/` ([found media](../../packages/world-pack-sdk/docs/visitor-policy/found-media.md)), whichever parts are on, and no other file there. They need no setting, bucket or budget. A file that is missing, of the wrong kind or behind a symbolic link stops the deploy, naming the thing and the file. Store large ones with Git LFS if you like: the world's deploy workflow checks them out.
- **The bucket.** `making` and `uploads` keep files in the desk's bucket, named in `resources.buckets.mediaDesk` with the environment's prefix (`clockgrove-<world>--<environment>--media`, for example). The deploy keeps finished items under `kept/`, and holds uploads under `hold/`, where the bucket deletes them after a day even if the desk never runs again.

Each deploy secret is declared in `<environment>.secrets.json` with consumer `media-desk`, and stored as a secret of the world repository's GitHub environment under the same name. Only those its parts use are declared or read. `MEDIA_DESK_OWNER_TOKEN` is the owner's own bearer token for the desk's `/owner/` routes, at least 16 characters. The store key is an R2 API token's access key, scoped to the desk's bucket, with Object Read & Write.

## The deploy's check

Before anything is applied, the deploy, and `pnpm world:deploy --world <dir> --environment <name> --plan` with no account, check the desk's settings and secrets, and read the world's look file and sound set as the desk will and the pack's media files as its build does. They stop with one line naming each missing or wrong one and the part that needs it, never its value, for example:

```text
deployment refused: mediaDesk.budgetMicrousd: missing: a media budget in µUSD, for the making part; there is no default
media desk not ready: MEDIA_DESK_STORE_ACCESS_KEY_ID: missing from the deploy's environment (making); MEDIA_DESK_AI_GATEWAY_API_KEY: not declared in production.secrets.json (making)
```

The deploy then asks Cloudflare for a five-minute credential to push an image, which it doesn't use, to learn whether its token may publish to Containers. A token that may only read Containers fails this too. If it can't, it stops before anything changes, with `CLOUDFLARE_API_TOKEN cannot reach Cloudflare Containers (HTTP 403): the media desk needs the permission Account › Containers: Edit`.

`--plan` also shows a `mediaDesk` section: the desk's address, the look file, sound set and media files it is given, its Worker and container, their region, the bucket and its location hint, the secrets the parts use, and the token permission. OpenTofu's plan lists the desk's keys, bucket and route.

## The token permission

The world's `CLOUDFLARE_API_TOKEN` needs one permission beyond a world's own to run the desk: **Account › Containers: Edit**. The deploy uses it to push the desk's image to Cloudflare's registry and publish its container. Granting it is the owner's decision. A token without it can't deploy a world with the desk on, or turn a desk off. A world that never had a desk never uses it. The desk's Worker and route use the Workers Scripts and Workers Routes permissions the world's token already has, and its bucket uses Workers R2 Storage.

## What the deploy does

The world's normal deploy (`pnpm world:deploy`, run by `deploy.yml`) does all of this in the same run:

1. **Keys.** OpenTofu makes two 32-byte seeds (`random_bytes.media_desk`), kept in the world's state. From them the deploy derives the world's and the desk's Ed25519 keys, in memory. The world gets its own private key as `MEDIA_DESK_SIGNING_JWK`, and the desk's public key and address in `MEDIA_DESK`. The desk gets its own private key and the world's public key. The owner copies no key from one to the other.
2. **Bucket.** OpenTofu makes the desk's bucket, when one is named, beside the database.
3. **Desk.** Wrangler builds the desk's image from `apps/media-desk/Dockerfile` at the pinned commit, on the deploy's runner, with the world's look file, sound set and media files in it, and pushes it to Cloudflare's registry. It publishes the desk Worker, `clockgrove-<world>--<environment>--media-desk`, with one Container (instance type `standard-1`: ½ vCPU, 4 GiB) and one Durable Object that owns it. The Worker's one secret, `MEDIA_DESK_CONTAINER_ENV`, holds the desk's whole environment: its parts, keys, store addresses, settings and the secrets its parts use.
4. **World.** The world's Worker is published after the desk, with `MEDIA_DESK`, `MEDIA_DESK_SIGNING_JWK` and a service binding to the desk's Worker (`MEDIA_DESK_SERVICE`). The world's own requests go through the binding; players' browsers use the address.
5. **Address.** The routing stage adds the route `<runtime host>/media-desk/*` to the desk's Worker. The desk answers at `https://<runtime host>/media-desk`, on the world's own host, so it needs no DNS record or certificate of its own.

The image is built only by the deploy, never from a developer's machine. The build reads only what the repository's root `.dockerignore` lets in. The desk's dependencies are installed, not bundled, so the LGPL parts that `@clockgrove/assetgrove-make`, the sound encoder and the iPhone photo reader bring stay their own replaceable packages. Their notices ship in the image under `/usr/share/doc/clockgrove-media-desk/` ([NOTICE.md](../../apps/media-desk/NOTICE.md)).

The desk runs a single instance, because drawn pictures keep their tickets in memory. A request that finds it stopped starts it, which takes a few seconds. After a deploy that changes the desk's settings, the first request ends the desk that runs with the old ones, giving it 15 seconds to finish its work, and starts it with the new.

## Where it lands, and how to check

Everything is placed by the database's region, the nearest each provider allows. For `aws-us-west-2` that is western North America:

| What | Placement | How to check |
| --- | --- | --- |
| Container | region constraint `WNAM` | `pnpm exec wrangler containers list`, then `wrangler containers info <id>`: its constraints and its instances' locations |
| Durable Object that owns it | location hint `wnam` | the Worker's logs in the dashboard (Workers & Pages › the desk Worker › Logs) show the colo that served it |
| Desk Worker | the world's own placement (`placement.region` in its Wrangler file) | the dashboard's Settings › Runtime › Placement |
| Bucket | location hint `wnam` | `pnpm exec wrangler r2 bucket info <bucket>`: its `location` |

A location hint is a preference, not a promise. Cloudflare places a bucket by its hint when it is made, and never moves it afterwards. A bucket made before this deploy keeps its place, and the deploy leaves it there. To move it, make a new bucket under a new name ([how](#changing-its-bucket)).

## Turning it off

Remove the `mediaDesk` block and deploy. The deploy publishes the world without `MEDIA_DESK`, so the world answers media as off. It deletes the world's `MEDIA_DESK_SIGNING_JWK` secret, the desk's Container application and its Worker, then the routing stage removes the desk's route and its keys. A container of the same name that doesn't belong to the desk's Worker is left, and the deploy names it. The token needs Account › Containers: Edit for this too, and the deploy checks it before anything changes. The bucket and its kept files stay. The plan review refuses any plan that deletes a bucket, so keep `resources.buckets.mediaDesk` named. Turn the desk off before you retire an environment, because retirement doesn't remove the container. Files under `hold/` still expire after a day.

If the desk is down, or its container fails to start, the desk Worker answers `503 media-desk-down`. The world gives no picture, sound or upload for a desk that doesn't answer, and play goes on in words.

## Changing its bucket

Never point a desk at an empty or different bucket while its world runs. The world asks the desk every hour which of its files are still kept, and deletes from the world, for good, what the desk no longer has ([why](../protocols/media-desk.md#when-the-desk-deletes-it)). Copy everything under the kept store to the new bucket first, or turn the desk off before the change and on again after the copy: a world with its desk off compares nothing.

## The real deploy

The world's repository deploys as it always does: a workflow of its own, started by hand, calls Clockgrove's reusable deploy at the pinned commit ([infrastructure](infrastructure.md#deploying-a-world)). Its GitHub environment holds the desk's secrets beside the world's. For example, `.github/workflows/deploy.yml` in the world's repository:

```yaml
on:
  workflow_dispatch:
    inputs:
      environment: { required: true, type: string }
      quality_run_id: { required: true, type: string }
permissions: { contents: read, actions: read }
jobs:
  deploy:
    uses: clockgrove/clockgrove/.github/workflows/deploy.yml@<CLOCKGROVE_COMMIT>
    with:
      world: .
      environment: ${{ inputs.environment }}
      candidate: <CLOCKGROVE_COMMIT>
      quality_run_id: ${{ inputs.quality_run_id }}
    secrets: inherit
```

`<CLOCKGROVE_COMMIT>` is the commit in the world's `CLOCKGROVE_COMMIT` file. `quality_run_id` is that commit's successful, dispatched Quality run on Clockgrove's `main`, whose `quality-evidence` the deploy checks and publishes from. The world repository's `CLOCKGROVE_EVIDENCE_TOKEN` secret lets the workflow read that run.

```sh
# From a Clockgrove checkout at the pinned commit, with the desk's secrets in the shell and no
# account: the settings, the secrets, and what would be created.
pnpm world:deploy --world <dir> --environment <environment> --plan
# The pinned commit's Quality run: its databaseId is quality_run_id.
gh run list --repo clockgrove/clockgrove --workflow quality.yml --event workflow_dispatch \
  --status success --commit <CLOCKGROVE_COMMIT> --json databaseId,createdAt
# The deploy, from the world's repository; the environment's reviewer approves it.
gh workflow run deploy.yml --repo <owner>/<world> -f environment=<environment> -f quality_run_id=<id>
# Clockgrove's own fixture world, on staging, through its guarded release.
gh workflow run release.yml --repo clockgrove/clockgrove -f environment=staging \
  -f candidate=<qualified main commit> -f quality_run_id=<id>
# Afterwards: the desk answers on the world's host.
curl -s https://<runtime host>/media-desk/no-such-route              # {"error":"not-found"}
curl -s -X POST https://<runtime host>/media-desk/intake      # uploads off: {"error":"media-part-off","part":"uploads"}
```

`pnpm world:deploy` without `--plan` is the step that workflow runs. It isn't a command to run by hand on its own: it stops without the downloaded evidence (`CI_EVIDENCE_DIR`), `QUALITY_RUN_ID` and every deploy secret, which the workflow supplies.

The deploy logs `media desk: https://<runtime host>/media-desk (wnam)` once the desk is published, and `media desk removed: …` for each part it removes when the desk is turned off. The runner needs Docker to build the image. GitHub's `ubuntu-26.04` runners have it. The desk's publication shares the deploy's limit of 300 s for each call (`tofuLimits.callSeconds` in `scripts/ci/deploy.mjs`), and the image build counts against it.
