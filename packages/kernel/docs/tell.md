# Tell

The `social.tell` version 1 world command takes `recipientId`, `subjectId`, and a belief
`relation`. The sender is the effective actor of an authorized actor proposal. Both actors must be
active within the same space and frame. The recipient must be within the world behavior perception
range, or at the speaker's position when the pack declares no range. The subject must be active.

The journal's `social.told` event records the statement. Its only potential cognitive observer is the
recipient, who needs full perception and attention to form a private `hearsay` episode and
`testimony` belief revision. The view still respects the world's modality, occlusion and privacy
policy. The statement leaves the subject's physical state unchanged.

Confidence is `floor(base × trust / 10000)`. The base is `testimonyConfidence` from the [belief policy](beliefs.md#the-policy-resource),
capped by the speaker's confidence in the same proposition when their belief is hearsay.
Trust is the recipient's directed trust toward the speaker at the statement's simulation time,
with `strangerTrust` from the [relationship policy](relationships.md#the-policy-resource) when no edge exists. A zero weight forms no belief.
A stronger statement can replace a weaker hearsay belief. Further testimony leaves firsthand
beliefs intact. An actor that later gains firsthand evidence revises from that episode under the
ordinary reinforcement and weakening rules.
