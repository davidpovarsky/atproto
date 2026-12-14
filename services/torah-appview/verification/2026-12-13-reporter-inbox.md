# Private reporter receipt inbox verification — 2026-12-13 UTC

## Source and accepted behavior

This candidate extends `9f69ea219014b67afed386c53217b9353218cbd0` in a separate
service build overlay. The accepted durable-cursor source, original compiled
outputs, shared dependencies and active two-hour test inputs remain unchanged.
The schema/handler contract is the checked-in `tools.ozone.inbox` Lexicons and
upstream Ozone receipt/seen behavior, restricted to capabilities this local
service actually owns.

| Source                                         | SHA-256                                                            |
| ---------------------------------------------- | ------------------------------------------------------------------ |
| `services/torah-appview/inbox.ts`              | `b03e009ab250ef28194b380abd3cc21d867051176a51cf6ea069b65cc017545b` |
| `services/torah-appview/runtime.ts`            | `eec3c9d93ec35b44f9cb55894849a0dbb74ca6617966ec96dfc21bd4fbaf2f4f` |
| `services/torah-appview/tests/inbox.test.ts`   | `7bbb69d5d46d8bbb802a7307257a125575b8109a30ca0e572639cff736ae9246` |
| `services/torah-appview/tests/runtime.test.ts` | `ea68959f8bca559393e7c7045eea8e3d4c82c12694357188a110ee0ec11b8590` |
| `services/torah-appview/package.json`          | `d3c179d165bbd4cee057d8cac616e36735997960e661b4432518b873af9fe3b9` |
| `services/torah-appview/tsconfig.build.json`   | `613414052c4de2358738bc429892162d9d24a490866eadc1d0c6250e0ed733c0` |

The local service now exposes authenticated caller-owned `listReports`,
`getReport` and report-section `updateSeen`. It reuses the verified account
read/write scopes, existing local service identity and existing four-connection
chat pool. An indexed caller cannot preview another DID; a foreign and missing
report ID have indistinguishable `NotFound` responses. Views contain only the
stored normalized account/record/chat reference and submitted reason. They
remain the caller's historical receipt after target deletion or chat leave,
without hydrating the target or retaining copied body data from legacy extras.

Local receipts are unresolved and immutable: `status: pending`, and their
`updatedAt` is their `createdAt`. All/pending/unread/resolved filters and both
canonical sort fields/directions retain this actual model. Pages are bounded
at 100/default 50, with caller/filter/sort-scoped keysets preserving PostgreSQL
microseconds and the ID tie-breaker. The existing reporter/time/ID index is
reused. Seen state is an additive per-actor reports-section row. Its atomic
upsert clamps future inputs to database time and preserves the maximum under
concurrent writes. The account is rechecked in the transaction; validation and
commit precede success. Unsupported mixed sections cannot partially persist.

There is no moderator event ledger. Notification unread counts, actioned-subject
and account status, notification preferences and appeals remain typed 501
`MethodNotImplemented`. Submission count is not notification count. No action,
resolution, push event, moderator role, external destination or production DID
has been invented. Existing report and upstream legacy tables are untouched.

## Actual validation and retained failure

Node.js 24.24.0, Vitest 5.1.1 and genuine PostgreSQL 17.12 ran in an isolated SCRAM
loopback cluster, with fsync/synchronous_commit/full_page_writes enabled. The
fixture uses real P256/Secp256k1 signatures through the installed AuthVerifier;
its identity-key lookup and minimal actor/record data are synthetic. Full runtime
cases use actual upstream AppView/Bsync migrations and the compiled new service.
No PDS/client proxy acceptance is implied. Work was pinned to CPUs 1/2, separate
from the unchanged sustained test on 5/6 and the coordinated Web lane on 7/8.

| UTC start | Cohort                                                           | Actual result                              | Receipt directory                             |
| --------- | ---------------------------------------------------------------- | ------------------------------------------ | --------------------------------------------- |
| 01:07:27  | Initial inbox and affected compiled runtime                      | 48 PASS / 1 FAIL of 49; runtime 14/14 PASS | `inbox_checks/acceptance-1797124047915302770` |
| 01:17:17  | Changed inbox fixture and one additional signed-write-scope case | 36/36 PASS; runtime not repeated           | `inbox_checks/acceptance-1797124637614067377` |

The failed assertion expected fractional query `limit=1.5` to be rejected. The
pinned XRPC decoder uses `parseInt` for integer query parameters, so the actual
canonical result is a one-item page. The corrected case preserves this upstream
behavior and still rejects zero, negative and above-maximum limits. Product
bytes did not change. The new inbox tests were also changed from global hooks
to fixture-owned disposable lifetimes, which justified rerunning that entire
changed file. The initial failure and exact initial source remain retained.

Thirty-six inbox cases cover four unauthenticated methods, six invalid signed
credential/scope classes, signed mutation-method binding, alternate audience and
unindexed actors, all four normalized subject kinds, stripped historical extras,
references after target removal, foreign-ID privacy, unsupported capabilities,
four sort/microsecond/tie variants, page bounds and malformed/scoped cursors,
inter-page insertion, precise read boundaries and per-actor privacy, future clamp,
non-regression, concurrent updates, unsupported mixed sections, failed SQL
rollback, repeated migration and fresh-connection persistence. The one new full
runtime case sends a real authenticated report, reads it through the mounted
inbox, marks it seen and observes typed notification-count refusal. Thirteen
previous runtime cases also passed in the initial run and were not repeated.

This is **37 new distinct cases**, giving **416 cumulative distinct accepted cases**, not one all-416 passing run. The targeted
run took 7.549s including runner overhead (Vitest 6.67s), peaked at 467,083,264 bytes
of owned process-tree RSS, and recorded 110 loopback connections with zero
external attempts. PostgreSQL stopped successfully, its PID file was absent,
and the test process group had no live members before cleanup and needed no
signals. Both runs preserve their receipts and source hashes.

The product compilation, test typecheck, scoped formatting and lint passed.
The final formatter changed only test layout; the linter changed no file. No
package version, dependency, root lock entry, generated Lexicon or shared compiled
module changed. CI gains only the fifth dedicated database environment and
creation line. Canonical GitHub Actions remains externally disabled; no dispatch
or permission retry occurred.

Changesets excludes this unversioned private service from named npm bumps. Its
CLI created the empty release-note entry; the environment's default pnpm formatter
failed, so the same installed Prettier completed formatting directly. This is a
source-commit release with no invented npm version. The exact CLI failure and
subsequent formatting/status receipts are retained.

## Independent review and remaining acceptance

Independent I1 review accepted the frozen ten-file source/context manifest
`db9020c29449e5c49aefe6d673c9321b4ebb83d9458947f3c84b6fece1bb6efa`
and four documentation files with no blocking finding. The reviewer verified
reporter/reference privacy, canonical schema and signed scope, keyset precision,
transactional watermarks, runtime composition and the cumulative receipt mapping
without rerunning tests. Receipt: `qa_recovery/reporter-inbox-i1-review.json`;
SHA-256 `1e1de5f44f2d2713a456eac0eeec4c8daedb054ffd3e86a62dc34454288c9468`.
The compiled private runtime manifest is
`c1c7c3bf7611a1e054ae7aba376b0207f26edfde21da2aed1815447213acaf7f`.
All inherited Bsky/Sync/service module-resolution targets match the accepted 9f
snapshot; the new runtime remains separate from the ongoing sustained cohort.

Full PDS/Web/Native inbox interaction, discoverable protected public transport,
moderator actions/appeals/event delivery, retention/erasure policy, production
query performance, container build, remote CI and deployment are separate gates.
A read watermark or pending receipt does not satisfy those capabilities.

A consistent backup must include `torah_inbox_seen` with `torah_report` and the
existing schemas. Older service binaries preserve the new table but remove the
inbox/read-state behavior; rollback must disclose that unavailability and retain
all previously accepted chat privacy and durable-ingestion constraints. No
production migration, write or rollback was performed in this increment.
