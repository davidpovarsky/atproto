# Project Board

This is a living working-memory document for this repository.
It is intentionally lightweight. Humans and coding agents should update it when useful discoveries, ideas, plans, optimizations, problems, or follow-up work arise during normal development.
Do not turn this into a duplicate issue tracker or a dump of temporary thoughts.

## Inbox

Quick captures that still need classification.

## Ideas & Opportunities

Potential improvements, features, optimizations, or architectural ideas.

## Discoveries & Tips

Useful technical discoveries, undocumented behavior, shortcuts, implementation tricks, platform behavior, or reusable knowledge discovered while working.

- The client uses the CDN-style `avatar_thumbnail` preset, while the bundled image server supports `avatar`. A service-local GET/HEAD prefix alias must run before the image route and reuse its validation, cache, and existing rendering size.
- Torah chat service authentication must use the AppView standard verifier: the actor is the verified JWT issuer, and `#bsky_chat` selects the proxy endpoint rather than forming part of the JWT audience. Register the advertised bare DID as an alternate audience.
- Concurrent new direct-chat opens use a stable full-SHA256 pair identifier and one atomic SQL statement; preserve legacy pair IDs and keep authorization independent of ID guessability.
- DM declarations default to `following`, with the recipient following the sender. Existing accepted direct chats continue after privacy-setting changes; availability, creation, and send checks must share the same block/actor-status policy.
- `services/torah-appview` runs TypeScript directly on Node 24. Its local `.ts` imports are intentional; the build config rewrites them for compiled output. Chat SQL regression tests require an empty isolated database and refuse an existing `torah_appview` schema.

## Experiments / Investigations

Things worth testing or researching before deciding whether to implement them.

## Open Questions

- Minimatch GHSA-g3hv-75wg-m249 still covers the 7.x-10.x dependency lines and has no same-major backport. Audit the glob consumers and validate an upgrade to 11.x separately; backports for the earlier advisories do not close this remaining issue.
- The current upstream AppView auth API uses `standardRead()` / `standardWriteService()` and `auth/verifier.js`; the Torah service adapter and its actual-verifier fixture must migrate together before accepting an upstream-based runtime. Preserve per-method authorization and the bare chat service DID as an alternate audience.
- `@atproto/bsync` now requires `dataplane.urls` / TLS configuration. Keep the independent loopback topology explicit when upgrading the Torah service; an absent `dataplane` object fails during startup.
- Before building Torah service images from the updated workspace, align the pinned pnpm/Node versions, service `files` field, codegen, and notification/feed configuration with upstream. A clean source merge alone does not establish startup, migration, or deployment compatibility.

Important unresolved questions or uncertainties.

## Planned / Todo

Concrete work that is worth doing but is not part of the current task.

Use Markdown checkboxes where useful:

- [ ] Example item

## Done

Completed items that are still useful to retain because they document an important decision, discovery, or implementation.

Example:

- [x] Example improvement
  - Implemented: YYYY-MM-DD
  - Commit/PR: ...
  - Notes: ...

## Archive

Older completed/superseded items that still have historical value.
