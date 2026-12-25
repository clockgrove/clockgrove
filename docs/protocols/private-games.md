# Private games over HTTP

The local world serves [private games](../../packages/simulator/docs/private-game.md) from its
visitor pack at `/v1/private-games`. Each game begins at genesis. No action changes the shared world.
A deployed world serves the same player routes when it is set up for them; see [Hosted](private-games/hosted.md).
[World, player, time, act, game and invitation](../world-and-play.md) are defined once for every world. In these
routes `turn` is a count of accepted actions, not a length of time.

Run `pnpm dev:world --pack <directory>` with a pack that declares a visitor policy.
The service starts from the seeded pack. The first visitor policy's optional `game`
defines points, ranks and the win condition. Without a win condition, play is open-ended.
Packs without a visitor policy serve only the existing shared routes.

[word-budget]: # (124)

## Pages

- [Actions](private-games/actions.md)
- [Answers](private-games/answers.md)
- [Assists and hints](private-games/assists.md)
- [Carry on in another app](private-games/carry-on.md)
- [Caves](private-games/caves.md)
- [Characters](private-games/characters.md)
- [Client calls](private-games/client-calls.md)
- [Copy a recorded game](private-games/copy.md)
- [Deploy files](private-games/deploy-files.md)
- [Expeditions](private-games/expeditions.md)
- [Hosted](private-games/hosted.md)
- [List retained games](private-games/list.md)
- [Bring a photo or recording](private-games/media.md)
- [Model costs](private-games/model-costs.md)
- [Opening a model request](private-games/model-requests.md)
- [Narrator](private-games/narrator.md)
- [News while away](private-games/news.md)
- [Perceptions](private-games/perceptions.md)
- [Play together](private-games/play-together.md)
- [Programs that play for guests](private-games/programs.md)
- [Referee](private-games/referee.md)
- [Refusals](private-games/refusals.md)
- [Play requests](private-games/requests.md)
- [Start and resume](private-games/start-and-resume.md)
- [Storage and limits](private-games/storage-and-limits.md)
- [Together](private-games/together.md)

[word-budget]: # (87)
