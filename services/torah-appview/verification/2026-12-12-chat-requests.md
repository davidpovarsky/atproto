# Direct chat request verification — 2026-12-12 UTC

## Source and behavior

This candidate extends `0eed4f400953d39f89b3d0758d35b4323b700ad5` without changing upstream packages, pinned Lexicons, dependencies, runtime wiring or production configuration.

| File                        | SHA-256                                                            |
| --------------------------- | ------------------------------------------------------------------ |
| `chat.ts`                   | `efa05fb8db14e2c06dcbab51f22bc7c50846aed00c7fe6aa5986a2d665d84d35` |
| `chat.security.test.ts`     | `ef6b34dc0d66d7fc487a9826f89df4049d5c190c170d0e8b35764d7874a2fd2b` |
| `tests/chat-events.test.ts` | `9bafe4b95f8b41fb772848d3473af6e9ee24f9c6dad2637cc7023384c85fd978` |

The migration preserves existing accepted conversations and adds explicit per-actor request status. New pairs start pending. Sending the first message accepts only its sender in the same transaction; replying accepts the acting recipient. Explicit acceptance is actor-scoped, idempotent and emits a private monotonic-TID event without marking messages read. Delivery or batch failures roll back the state transition as well as all messages and events.

Request lists contain actual incoming visible content and use bounded scoped pages. Accepted and request unread counts are independently capped at 100; bulk reads honor the selected status without accepting requests. Empty pending pairs never confer recipient consent or bypass changed incoming settings. Blocks and unavailable/deleted-account guards remain enforced.

Legacy accepted-only list cursors remain usable for accepted/all views; newly returned cursors bind the membership-status filter. The native event-before-history TID path also accepts the caller's private acceptance event and rejects another actor's private cursor. Account export includes owned empty pending memberships through an internal export-only page mode, while public inbox lists continue to suppress them.

## Actual execution

The executor used Node.js 24.24.0, Vitest 5.1.1 and genuine PostgreSQL 17.12 on loopback with SCRAM-SHA-256 authentication. Three separate task-owned databases isolated unread, event and actual AppView/Bsync runtime tests. All accounts, messages and deliberate transaction failures were synthetic; the cluster stopped cleanly after each invocation.

| Execution                                              | Result                                                     | Scope                                                                                                                                                    |
| ------------------------------------------------------ | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Four affected service files, 21:12 UTC                 | 242 passed out of 242                                      | Complete affected suite, including eleven new SQL request-lifecycle cases and four new real-verifier route cases. Duration 12.49 seconds.                |
| Export/list correction, 21:14 UTC                      | 26 passed; 160 intentionally not run in the selected files | One new empty-pending-membership export case, existing export cleanup/snapshot cases, request lifecycle and legacy list fixtures. Duration 3.85 seconds. |
| Final source/test typecheck and compiled service build | PASS                                                       | `tsc --build tsconfig.json` and `tsc --build tsconfig.build.json`.                                                                                       |
| Scoped lint                                            | PASS                                                       | No errors; one inherited `express.json` default-import warning.                                                                                          |
| Formatting and whitespace check                        | PASS                                                       | Pinned Prettier and `git diff --check`.                                                                                                                  |

These executions cover **243 distinct affected cases cumulatively**, not a single 243-case invocation. The second run followed a narrow self-review correction: the public inbox's suppression of empty pending pairs must not suppress owned membership data from JSONL export. It added an internal export-only flag and separate cursor scope. Unrelated passing cases were reused.

The request coverage includes first-send and reply transitions, private acceptance and idempotence, empty-pair privacy, later blocks, status-specific reads, 105 request plus 105 accepted fixture conversations with independent 100-count caps, microsecond paging, actor/filter cursor rejection, migration/reinitialization, accept and batch rollback, decline/re-invitation policy, and both empty and populated request export. Existing regression fixtures explicitly represent pre-migration accepted conversations.

Raw receipts are `request_checks/acceptance-1797109949242622040.json` and `request_checks/acceptance-1797110065641261835.json`. They record exact source hashes, commands, environment and database shutdown. Timestamps here are UTC converted from the receipt epochs; Vitest displayed Asia/Hebron local time.

Independent R2 review accepted the final six-file frozen snapshot and export correction without a blocking finding. Receipt: `qa_recovery/backend-review/request-r2-review.json`; SHA-256 `aa1070f7a167caf586597fc143219bb17c68c5d94b45914a634693828e45487f`. QA did not rerun the SQL suite.

## Acceptance boundaries and rollback

This receipt establishes isolated service behavior, real SQL persistence and the stated signed-authentication/runtime checks. It does not establish the new request flow in the complete PDS/Web/native client, public HTTPS chat discovery, a Docker image, remote CI, production deployment, backup restoration or chat push delivery. Group creation and group join-request workflows remain disabled and are not implemented by this change. Reply and shared-post view fidelity remain the next enabled-client work.

After pending statuses are written, an older accepted-only binary is not a safe rollback: it ignores recipient consent and can treat an empty pair as permission to continue sending after incoming settings change. Preserve status and consent checks together with private deletion/account-erasure guards, or stop chat access while applying a forward fix. Backups must retain all chat tables and reconcile later privacy changes before a restore is exposed.
