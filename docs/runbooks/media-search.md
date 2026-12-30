# Finding a photo or recording

Ask `play_media` with your token and `find` such as “picture of the dog”. Try another detail if nothing matches. The first of up to ten suggestions can be wrong. A recording’s `time.startMs` and `time.endMs` locate the passage from its start.

## Turn it on

With no `mediaSearch` in the world environment manifest, deployment needs no index or search key. To opt in, run a private [GroveIndex 1.5.2](https://www.npmjs.com/package/@clockgrove/groveindex/v/1.5.2) server for this world and the private worlds started from it. Version 1.5.2 is the minimum supported server release. Configure the [default collection and erasure](../protocols/player-media.md#optional-brought-media-index). The deploy connects to that server. You operate it.

1. Choose models and placement before loading. Use the factory’s `deepgram/nova-3` for timed recordings. Tell players which services receive checked descriptions, transcripts and queries. Include prior uploads when considering consent.
2. Set `mediaSearch` to the server’s HTTPS origin in the environment manifest. Declare `MEDIA_SEARCH_KEY` for `runtime/media-search` in the corresponding secrets file and supply the collection’s write key in the deploy environment. Keep it out of the pack. Deploy as usual.
3. Leave `bringing.search` at its default `room` or choose `world` in the visitor policy. Whole-world searches use the same sight rules but recall falls in large collections. Moves can take time to reach the index above 256 visible items. During outages guests can keep playing.
4. Before disconnecting, finish pending deletions and erase the dedicated collection. Keep the same collection through upgrades.

## Models and placement

Start with hosted `cloudflare/qwen/qwen3-embedding-0.6b` for multilingual play. The template defaults to English. Changing embedding model requires rebuilding. Hosted queries add a network wait. Quality outside English is unmeasured. Try exact words in Chinese, Japanese and Thai too. For direct audio ingestion GroveIndex’s default speech model covers English and 24 other European languages. Set `GROVEINDEX_SPEECH=whisper-large-v3-turbo` for others. Clockgrove sends timed text from the world.

Keep server and bucket together near PostgreSQL. For a western US database choose bucket `--location wnam` and Container `regions: ["WNAM"]` before first deploy. Verify actual bucket placement. Western North America does not guarantee us-west-2. A server and S3 bucket in us-west-2 can share the region. Neither deployment has a measured response time here.

## Check the integration locally

From the Clockgrove checkout with the [development tools](development.md) installed, install GroveIndex separately. The sessions find `gidx` on `PATH` and start private servers with temporary stores.

```sh
prefix=$(mktemp -d)
npm install --prefix "$prefix" --ignore-scripts --no-audit --no-fund @clockgrove/groveindex@1.5.2
PATH="$prefix/node_modules/.bin:$PATH" pnpm exec vitest run --config scripts/media-search.vitest.config.mjs
```
