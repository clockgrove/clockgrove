---
name: realtime-visual-world
description: Rules for Clockgrove's realtime scene projection and its client SDK. Use when implementing or reviewing the scene WebSocket, the SpaceDO projection, snapshots and patches, convergence in packages/client, arrival and readiness, viewed-space navigation, transient cues, audiences and privacy, the plain-text client or the client conformance suite.
---

# Realtime scene projection

Clients render one canonical world. They never become an authority for it.

## Read first

These win over this page.

- `docs/protocols/scene-protocol.md`: the client wire contract.
- `docs/protocols/realtime-projection.md`: lanes, snapshots, patches, convergence, cues, arrival, navigation, audiences and privacy.
- `packages/client/README.md`: the SDK (connect, convergence, recovery, commands).
- `packages/client/conformance/README.md`: the suite any client must pass.
- `docs/protocols/world-presentation.md`: world inputs and asset ids.

## Ownership chain

```text
PostgreSQL journal -> SpaceDO authorized projection -> client convergence -> client renderer
```

- PostgreSQL owns every durable world fact; everything after it is rebuildable.
- Convergence (`reduceProjection` in `packages/client`) owns the last contiguous authorized projection and its revision. A renderer draws only what convergence committed.
- `@clockgrove/client` has no DOM, React or renderer types, so it runs in a browser and in Node. Renderers live in downstream clients.

## Rules

- **No client authority.** Clients submit typed intents and acknowledge revisions. They never commit movement, time, inventory, weather or history.
- **Contiguous patches only.** Apply the next revision or nothing. A stale, duplicate or gapped patch changes nothing; convergence requests backfill or a snapshot.
- **Compatibility fails visibly.** A mismatched projection is discarded, never shown as live, and reported as its `SceneCompatibilityCode`.
- **One truthful readiness path.** `WorldBootState` runs from `route_resolving` to `scene_ready`; `text_ready` is the other arrived state.
- **The text path is a full projection.** Every interaction resolves by entity ID with a text equivalent; the plain-text client (`pnpm text-client`) proves it.
- **Server-returned actions only.** Clients show the effective actions the server returned; never infer permission from ownership or proximity.
- **Cues are presentation.** They expire and dedupe; losing all of them changes no meaning. They never enter the journal.
- **Motion is interpolated, not invented.** The server commits movement; a client may animate, never pick a destination.
- **Keep navigation apart.** Camera movement, `ChangeViewedSpace`, following an actor, embodied movement, object mobility and operator inspection are different operations. Camera location is not persona location.
- **Privacy before delivery.** Only `public_scene` enters the shared projection; `privateCognition` reaches only an audience the server allowed. On an authorization change, purge now-unauthorized state.
- **Why is evidence.** Why reads recorded command and decision evidence (`/v1/runtime/why`), never a guess from the current frame.
- **Renderer-neutral data.** No texture IDs or sprite handles in contracts or durable IDs. A world binds semantic presentation roles to asset ids.

## Testing

Follow `docs/runbooks/testing.md`: one integration test per claim through the real path. `pnpm run test:projection` runs the contracts' scene tests; `pnpm run test:realtime` runs the runtime's scene delivery files against PostgreSQL. A protocol rule a client must follow belongs in the conformance suite.

## Reject

Renderer-specific fields in contracts, client-authoritative inventory or movement, unversioned scene blobs, private cognition in shared projections, static images presented as a live world.

[word-budget]: # (570)
