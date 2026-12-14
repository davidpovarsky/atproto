# Local moderation report verification — 2026-12-12 UTC

## Accepted scope and identities

This increment extends `21bd1488b23ccce4e5f45fd571144b02ae3e2551` with authenticated, locally persisted `com.atproto.moderation.createReport` receipts. It uses the installed XRPC server for pinned input/output validation, payload limits and error responses, and reuses the same verified account write authenticator as chat. It adds no external forwarding, public report lookup, moderator action, group feature, push worker, production identity or DID publication.

| File                                  | SHA-256                                                            |
| ------------------------------------- | ------------------------------------------------------------------ |
| `reports.ts`                          | `647ec1e9a6abcdbc76d13593e42840de7cbfde525af954e7493e348f2ab17d58` |
| `runtime.ts`                          | `3746d38c35bd8e367d8c7fec8c177f2e1306bae11a5f7434f7d6c8ab21734620` |
| `tests/reports.test.ts`               | `daa38125f883665640efe037b0c9a041c37a419f7ba8babbdf9f081ae12af00e` |
| `tests/runtime.test.ts`               | `5cee3fb6f4b42dd0137722aaccd135338fc261296a2d41dbbe0cfe5dcaf85923` |
| `package.json`                        | `eaa199a47eae2c4131b408ecf650c4c9952a64d9aa3028eefbf2de4388242c2f` |
| `tsconfig.build.json`                 | `301141640f91326cad0405ce2f2c3a45acb9061ee4885daa49959ab0cfd1fa5c` |
| `.github/workflows/torah-appview.yml` | `71aa04dd066eb60c79a27207f14093cffb31db1744cdaa2a4bed4546986d8df9` |

The runtime's existing moderation identity is `config.modServiceDid = signingKey.did()`, where the key comes from `TORAH_APPVIEW_SIGNING_KEY`. No literal production DID value was inferred from source or synthetic tests. The primary service audience and existing chat alias remain unchanged. The client integration owner can select the configured AppView route for cohosted operation. The PDS's explicit `#atproto_labeler` path still needs a discoverable service endpoint and protected transport; a shared service audience alone does not establish that deployment route.

The source investigation found that the client report dialog constrained chat and selected reasons to the public Bluesky authority, while push registration used a public `serviceDid` in its payload. Those are coordinated client concerns. The accurate server finding is **no current report handler/persistence path**: upstream migrations do retain a legacy `moderation_report` table. An early shorthand saying there was no report table was incorrect and was corrected during actual startup validation. This increment preserves that legacy table and its rows.

## Persistence and privacy contract

Authenticated reporters must be present in the independent actor index, including indexed inactive actors. Public account references require a locally indexed account. Strong references require an exact local URI/CID match. Chat message references require the current caller's membership, an enabled chat account, the correct conversation/message/sender, and a target that is neither globally deleted nor hidden for the caller. Conversation references require current access and a referenced member of the same conversation. The endpoint explicitly validates chat's open-union reference shapes in addition to the main pinned schema.

Private checks share-lock the existing chat head until the receipt commits, so a pending hide/leave/account-erasure mutation completes before those checks observe state. Reports do not allocate chat revisions or events. The service-owned `torah_appview.torah_report` holds normalized subject reference fields, submitted reason/tool metadata, verified reporter DID and database time. It never copies indexed message/post bodies or trusts a client-supplied reporter claim. No public listing route is installed.

Output is the pinned `{id, reasonType, reason?, subject, reportedBy, createdAt}` object with no-store headers. JSON-safe positive IDs are enforced in PostgreSQL, and output is validated before commit. Unsupported subject kinds return 400 `UnsupportedSubject`; missing local public targets or mismatched CIDs return 400 `SubjectNotFound`; unavailable private references share one generic 403 response. Authentication preserves verifier errors; input is limited to 100 KiB. SQL failures roll back without a receipt. The protocol does not promise exactly-once submission after a committed response is lost.

Rows remain after later indexed-subject deletion, preserving the submitted reference for eventual review. No staff-review/action API or retention/erasure workflow is claimed. This is an implemented receipt endpoint, not proof of moderator action or completion of every moderation feature.

## Actual validation

The executor used Node.js 24.24.0, Vitest 5.1.1 and genuine PostgreSQL 17.12 on loopback with SCRAM-SHA-256. Report tests use a fourth dedicated empty database. Real HTTP requests carry P256/Secp256k1 signatures through the installed AuthVerifier; only the DID-key resolver is a synthetic fixture. Report, identity-index and private chat checks execute actual SQL. Full compiled runtime cases use real upstream AppView/Bsync migrations and local services.

| UTC start | Execution                                                            | Result                                        | Receipt                                             |
| --------- | -------------------------------------------------------------------- | --------------------------------------------- | --------------------------------------------------- |
| 22:18     | New report and affected runtime suites                               | 38 PASS / 12 FAIL of 50                       | `report_checks/acceptance-1797113885265896135.json` |
| 22:20     | Corrected runtime, deleted-account and legacy-preservation cases     | 13 PASS / 0 FAIL; 38 unaffected cases skipped | `report_checks/acceptance-1797114018588743196.json` |
| 22:21     | Exact final table's separate-process persistence and insert rollback | 2 PASS / 0 FAIL; overlap only                 | `report_checks/acceptance-1797114100704552031.json` |

Eleven initial failures stopped at runtime startup because the first new table name collided with upstream's legacy schema. The correction creates a distinct `torah_report` table; it does not alter upstream columns, remove data or weaken the existing empty-database test guard. A new real SQL case preserves a populated legacy table across reinitialization and a new accepted report. The other initial failure was a fixture missing the required revision on a deleted-account marker; the fixture now uses the actual schema contract. Both failed and corrected receipts remain available.

All **40 new report cases** are covered cumulatively. They include four subject kinds, genuine receipt storage and stripped extra reference fields, both signature families/accepted audiences, old/new reason types, inactive local actors, eight invalid-token/scope/issuer cases, unindexed reporter denial, missing public targets/stale CID, malformed/unsupported subjects, reason/body bounds, seven private-visibility denial cases, same-conversation identity binding, unchanged chat revisions, an observed concurrent head-lock wait followed by hidden-target denial, missing-head refusal, SQL rollback, legacy preservation and separate-process persistence after indexed-subject deletion. Eleven affected runtime cases also pass after route composition changed, including the previously accepted shared-post/cancellation cases.

Combined with the earlier 264 distinct service cases, this gives **304 distinct cumulative cases**, not a single all-304 passing run. The final two persistence/rollback checks overlap the initial cases and are not counted again. No unchanged event/unread/security suite was repeated. Every PostgreSQL shutdown completed successfully.

The final typecheck, compiled build, scoped lint and formatting pass. One required type-only import-order correction followed the SQL runs; `report_checks/import-order-check.json` verifies that the emitted `reports.js` remained byte-for-byte identical (`1f5e3c01ff49b15c44f39f0cc620d1fa786e98b1b375547a5a2e5dd28abb43de`). No dependency or root lockfile changed. The existing CI workflow gained exactly two authorized lines for the report database variable and creation statement; no dispatch or permission setting changed.

Independent M2 review accepted all ten frozen file hashes with no unresolved blocking finding. It checked actual app message/conversation reference semantics, shared-head privacy serialization, local identity and exact URI/CID checks, reference-only receipt construction, route composition, preserved legacy data and the cumulative receipt mapping. No duplicate test run was requested. Receipt: `qa_recovery/backend-review/local-reports-m2-review.json`; SHA-256 `95027d80dc5aefc242579b1c9fa50b089759d2d673ede9e5da9320efce3a16e6`.

## Remaining gates and rollback

This validates the stated endpoint, signed scope, local SQL privacy/persistence and compiled runtime composition. It does not certify public HTTPS/DID discovery, the complete PDS/client reporting journey, production moderator access/action, retention operations, a container build, canonical remote CI, deployment, capacity or production backup/restore. The repository's Actions-disabled blocker remains separate; local checks do not replace it. Native push registration/delivery remains a different increment and gate.

Backups must add `torah_report` to the existing consistent database backup. A rollback to an older runtime preserves the new rows but removes the report endpoint; it must surface unavailability rather than pretend reports were accepted. The original upstream moderation tables remain unchanged. All existing chat privacy protections must remain active during any rollback.
