# Narrator

When the pack declares a [narrator](../../../packages/world-pack-sdk/docs/visitor-policy/narrator.md),
every answer includes `narrator`. Use the client SDK to list `narrator.voices` and resolve the
player's preferred ID.

```ts
import { selectNarratorVoice } from "@clockgrove/client";

const voice = selectNarratorVoice(answer.narrator, preferredId);
```

Keep the preference local to the [player](../../world-and-play.md#player). A missing or unknown ID selects the pack's
default. Use the voice only for presentation. All facts come from the rest of the answer.

[word-budget]: # (69)
