# Chat account and export verification — 2026-12-12 UTC

## Source and behavior

This candidate extends `a1efed3c2f60f2c9797facca2184189034476f49` without changing upstream packages, authentication-verifier code, pinned Lexicons, dependencies or production configuration.

| File                        | SHA-256                                                            |
| --------------------------- | ------------------------------------------------------------------ |
| `chat.ts`                   | `c9ce63661b5841596faf65b34458e8fc9632d2c9aaf08bddbbf9e94d9ccbb2b0` |
| `chat.security.test.ts`     | `9756dbbe3ef8c890757629051f700854e23e152b9d657f9df9f00d167da809d5` |
| `tests/chat-events.test.ts` | `cab505d3f043dce48d6babec998b5cfbacb1db308411b3af175d70eef11ad421` |

The change implements the existing client's account-deletion, JSONL-export and notification-preference calls. Deletion is an idempotent transaction for the authenticated actor: authored bodies become tombstones, its reactions and private state are removed, peer messages remain, and subsequent chat access is disabled. Minimal disabled-account and peer-required references remain. The separate PDS deletion is still the client's responsibility.

Export uses bounded pages from one read-only snapshot, respects HTTP backpressure and releases the database connection after cancellation, delayed acquisition or asynchronous database connection failure. It exports only current caller-visible data and never holds the global chat mutation-head lock. Notification preference updates persist only the provided categories for the verified caller.

## Actual test execution

The isolated executor used Node.js 24.24.0, Vitest 5.1.1 and genuine PostgreSQL 17.12 on loopback with SCRAM-SHA-256 authentication. Separate task-owned databases isolated the unread, event and actual AppView/Bsync runtime fixtures. All accounts, messages, preferences and connection failures were synthetic. Each database run shut down cleanly.

| Execution                                   | Result                              | Scope                                                                                                                                                                                                                                        |
| ------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Four affected service files, 20:43 UTC      | 208 passed, 17 failed; 225 cases    | All SQL and compiled-runtime cases passed. The 17 old security assertions assumed no database read, or that the business query was first, before the newly required deleted-account status check. This original failed receipt is preserved. |
| Corrected security assertions, 20:44 UTC    | 17 passed, 99 intentionally not run | They now assert the exact sole account-status query for invalid business input and locate the intended business query. All unauthenticated/bad-signature zero-database assertions remain intact. Product code was unchanged for this rerun.  |
| Export lifetime regression cases, 20:51 UTC | 4 passed, 50 intentionally not run  | Independent review identified pre-acquisition disconnect and asynchronous checked-out PostgreSQL error handling. Both were fixed. Two new cases and both affected existing export cases passed.                                              |
| Final source/test typecheck                 | PASS                                | `tsc --build tsconfig.json`.                                                                                                                                                                                                                 |
| Final scoped lint                           | PASS                                | No errors; one inherited `express.json` default-import warning.                                                                                                                                                                              |
| Final formatting and diff check             | PASS                                | Pinned Prettier and `git diff --check`.                                                                                                                                                                                                      |

The durations shown by Vitest were 13.78, 4.34 and 2.96 seconds respectively. These executions cover **227 distinct affected cases cumulatively**, not a single all-pass 227-case invocation. Unchanged cases were reused after the narrow export lifetime correction. No unrelated image tests or broad monorepo suites were duplicated.

New coverage includes actor and preference isolation, concurrent partial updates, invalid inputs, account-erasure rollback, peer-content preservation, replay redaction, deleted-account access denial, idempotent retry, concurrent deletion/settings, real JSONL bytes, hidden/left/unrelated-content exclusion, and a 6,000-message snapshot while later messages commit. The queued-acquisition fixture uses an actual one-slot PostgreSQL pool; the asynchronous failure fixture terminates only its own isolated idle export connection to exercise the same client-error path as an idle timeout. Cancellation and error cleanup leave the service usable.

Raw execution receipts are `account_checks/acceptance-1797108185532612185.json`, `account_checks/acceptance-1797108257772998735.json` and `account_checks/acceptance-1797108691066104749.json`. Each records commands, exact source hashes, timing and database shutdown.

Independent A3 review accepted the final implementation and both lifetime fixes without further blocking findings. The review receipt is `qa_recovery/backend-review/account-a3-review.json`, SHA-256 `0826510a8cd0b4895436799bfe42ac25fba34a0f88547b5749284c69ebc9b188`. Its later documentation check corrected the displayed Vitest local times to UTC using receipt timestamps; no test rerun was needed.

## Remaining acceptance limits

No production deployment, production backup restore, Docker image, remote CI, native/Web screen acceptance, actual PDS account-deletion journey, real firehose permission propagation or chat push delivery was established by these tests. Saving notification preferences is real; enforcement by a chat push-delivery worker remains NOT_RUN because that worker is not implemented. Request inbox/acceptance and rich reply/shared-post fidelity remain the next enabled-client gaps.

Deletion markers, their read/write guards and the redacted data must be retained during rollback or restore. An older binary or database snapshot that ignores later deletions can expose removed content again. The candidate must pass the separate combined runtime and deployment gates before rollout.
