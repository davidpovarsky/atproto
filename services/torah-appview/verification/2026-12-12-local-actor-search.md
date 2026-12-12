# Local actor search — 2026-12-12 UTC

## Confirmed problem and scope

The existing local dataplane matched only a case-sensitive handle. A real
PDS-to-AppView baseline had already indexed and returned the Hebrew display name
`אביגיל — Search QA` through `getProfile`, but SDK `searchActors(q: "אביגיל")`
returned no actor. That failed receipt is retained; this increment does not
repeat the earlier valid social, chat or restart cohorts.

Starting from accepted push-capability source
`9dd23f32a86213f5b27cb9a6e0cd5989af808d16`, the shared local actor-search helper now
matches a case-insensitive handle or display name. A name contributes only when
the indexed profile has a current matching record with the same owner and CID,
and that record has no takedown. `EXISTS` prevents duplicate actors from changing
page cardinality. The original actor indexed-time/DID keyset, bounded page size,
public profile hydration, viewer block rules and presentation remain unchanged.
The V1, V2 and typeahead dataplane methods share this helper. No public search
service, data copy, migration, dependency version or post-search expansion is
introduced.

## Focused owner acceptance

At **23:14:19 UTC**, all **12/12** focused cases passed against real PostgreSQL
17.12 over SCRAM-authenticated loopback and the official Connect HTTP/RPC
transport. The test process took 3.33 seconds (2.88 seconds reported by Vitest
5.1.1), using Node 24.24.0 and one worker. The official `emptyDbFixture` created
and dropped its own uniquely named database. No fixture databases remained, and
the owned PostgreSQL server stopped cleanly.

| Cases | Contract exercised                                                                                                       |
| ----: | ------------------------------------------------------------------------------------------------------------------------ |
|     3 | Hebrew display-name search through V1, V2 and typeahead                                                                  |
|     2 | Case-insensitive handle/name and the existing leading-`@`/whitespace normalization                                       |
|     1 | Three one-item pages with equal timestamps, stable DID ordering and no duplicates despite an additional matching profile |
|     4 | A missing, taken-down, stale-CID or wrong-owner profile record contributes no display-name match                         |
|     1 | An indexed profile rename removes the old name and discovers the new name                                                |
|     1 | Handle-only discovery remains available without a profile                                                                |

The direct SQL fixture uses opaque synthetic reference strings solely to test
join equality and availability. It is not a PDS record-validation or real-CID
claim. Real PDS ingestion and the complete client-facing search path are separate
acceptance gates.

The source package compiles successfully. Scoped ESLint and formatting pass.
The new test also passes TypeScript checking against the real compiled package
and pinned dependency declarations. The filtered local graph lacks a `pg` link
at the original dev-infra source location; the scratch-only test config maps
that module to the already installed official `@types/pg` declarations. The
initial missing-type diagnostic is recorded, and no dependency or product source
was altered to address it.

Raw owner evidence is `acceptance-1797117259556445975.json`, its matching log and
Vitest JSON report. The prior accepted 339 distinct backend cases are retained;
this increment adds 12 for **351 cumulative affected cases**, not a single
351-case run. Repository CI remains externally blocked. The existing Torah
workflow now includes these exact source/test paths and a focused isolated SQL
step for when CI becomes available; no dispatch or settings change was made.

## Preserved artifacts and limits

The compiler emitted into a task-private Bsky package overlay. Before and after
the test, all **5,392** original shared Bsky output hashes matched. Existing
frozen runtimes and installed dependencies were not changed. A new runtime
snapshot reuses the accepted service JavaScript byte for byte and links only its
own Bsky dependency to this overlay. The candidate manifest records every
compiled file and explicit dependency link.

This increment does not establish search relevance/ranking, every post-search
filter, production-scale latency, Native UI behavior or deployment acceptance.
It adds no schema, so rollback does not require a data migration; reverting the
code restores the known display-name discovery defect. Durable Firehose cursor
recovery remains a separate open gate: the existing runner can advance after
swallowed parse/index failures, so persisting that cursor without an explicit
successful-indexing boundary would be unsafe.
