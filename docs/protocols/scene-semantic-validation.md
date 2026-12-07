# Scene semantic validation

These rules supplement the [scene protocol specification](scene-protocol.md).

The [generated standard JSON Schema](scene-connection.schema.json) also defines snapshot, patch,
transient-cue and operator-connection frames in its named definitions. Decimal wire revisions,
simulation times and movement times are canonical unsigned decimal **strings**, without a size
limit; numeric JSON revisions are refused. Compatibility names exactly the current projection
version. The SDK additionally accepts its own decoded bigint values when encoding.
Its public decoders accept bigint feed times, including those returned by
`WorldClient.readWorldStatus`, and Influence request and committed-receipt revisions. In JSON,
encode these fields as decimal strings.

Standard JSON Schema validation is the structural step. Consumers must also implement these
semantic checks, which the SDK enforces after decoding:

- Snapshot envelope and payload tenant, world, timeline and space identities agree, and the
  envelope projection revision equals the payload revision. Patch envelope revision equals
  toRevision; toRevision is strictly greater than fromRevision. Compare arbitrary precision
  integers (or canonical decimal string lengths followed by lexical order), never floating point.
- Cue timestamps denote real UTC calendar instants. expiresAt is strictly later than envelope
  sentAt, including fractional seconds through nanoseconds.
- Frame origins, gravity vectors and axes have exactly the declared dimensions. Axis names are
  distinct. Parent frame and transform occur together, a frame cannot parent itself, and transform
  translation and square basis match the dimensions. In a snapshot, frame identifiers are distinct;
  entity identifiers are distinct, and entity poses name an existing frame at its version
  with coordinates of that frame's dimensions.
- Hierarchy spaces are distinct, include the projected space, and have known parents without
  cycles. Each movement, activity and interaction names a distinct projected entity. Cognition
  references are distinct and each cognition actor is projected.
- Route endpoint coordinate counts agree. Surface zone identifiers are distinct, each channel's
  value does not exceed its maximum, and object hosts and non-null mark actors are projected.
  Surface references in patches are checked against the resulting scene when applying the patch.
- Interaction action kinds are distinct per entity.

The [passing and failing semantic examples](scene-semantic-examples.json) are complete wire frames.
Every frame in that file passes the standard schema; valid records whether the additional semantic
checks accept it. They include revisions beyond JavaScript's safe integer range, identity and
revision mismatches, inconsistent frame dimensions, missing hierarchy, route dimensions, hidden
cognition and channel maxima. The SDK test consumes this same file, so other language clients can
use it as a conformance corpus. Structural rejections (including an unsupported projection version)
are separate from these structurally valid semantic failures.

Interaction and HTTP browser refinements use the same example file. Entries with `decoder` name
the SDK decoder to apply; other entries use `decodeObserverSceneMessage`. Action kinds must be
distinct within an interaction summary. Directory entries must have distinct tenant/world/space
triples. Diagnostic patches advance their numeric revision. Status calendar fields equal the
quotient-plus-one and remainder of simulation time divided by positive day length; all calendar
fields are null without a day length. Say text must contain non-whitespace and occupy at most
1024 UTF-8 octets; bounded IDs must be trimmed and occupy at most 1024 octets. UTC timestamps
must describe a real calendar instant. Examples include positive and negative cases for these
rules; these negative values remain structurally valid JSON Schema instances.
