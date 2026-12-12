# Chat event and pagination verification — 2026-12-12

## Source and scope

The candidate is based on `0dcd53fff372d362eb7acbf5531c894bcbfb76e7` and changes only the Torah AppView service and its scoped changeset. The accepted runtime source has SHA-256 `abe9fc088697eacee2a1ab49deb34abcfe7baa627564590e18acb12a96bdea08` (`chat.ts`). The new integration suite has SHA-256 `460ee4870e51f070be878e202caa50c78d2c5a23c289c6dea2a0ecffcc9dd3d9` (`tests/chat-events.test.ts`). The authentication suite has SHA-256 `66c982efc0536c20eac8562577fa804c55e569b955dab7892b1ad60aa07a8eba` (`chat.security.test.ts`).

Independent source review checked transaction commit ordering, actor-scoped deliveries, leave/rejoin privacy, microsecond keysets and the existing client's event-before-history TID compatibility. No blocking finding remained in that reviewed snapshot. Review was separate from the implementation and did not rerun the tests.

## Executed acceptance

Execution used Linux x86-64, Node.js 24.24.0, the repository's frozen pnpm 11.11.0 dependencies, Vitest 4.1.10 and genuine PostgreSQL 17.12. The database was a new task-owned cluster listening only on IPv4 loopback, with SCRAM-SHA-256 host authentication, data checksums, 16 MB shared buffers and at most 20 connections. It contained only synthetic fixture data. The cluster shut down cleanly after the tests.

| Gate                                                   | Result | Evidence                                                                                                                                                                                                                  |
| ------------------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tooling build and required Lexicon/protobuf generation | PASS   | Existing repository generators completed before the service graph build. No tracked generated files or lockfiles changed.                                                                                                 |
| Service and referenced dependency graph typecheck      | PASS   | From this directory: `../../node_modules/.bin/tsc --build tsconfig.json`.                                                                                                                                                 |
| Focused service tests                                  | PASS   | From this directory: `../../node_modules/.bin/vitest run chat.security.test.ts tests/chat-unread-counts.test.ts tests/chat-events.test.ts --maxWorkers=2`; 3 files, 166 tests passed, 7.81 seconds, 2026-12-12 19:53 UTC. |
| Changed TypeScript file lint                           | PASS   | `../../node_modules/.bin/eslint chat.ts chat.security.test.ts tests/chat-events.test.ts`; exit 0, no errors. One existing style warning remains for the default Express import's `json` member.                           |

The two SQL suites used separate empty databases selected by `TORAH_CHAT_TEST_DATABASE_URL` and `TORAH_CHAT_EVENTS_TEST_DATABASE_URL`. They refuse an existing `torah_appview` schema; the new suite additionally requires its explicitly named loopback test database. No deployed database or user account was used.

The 21 new integration cases cover initial cursors, durable replay after an actual separate router process starts, future legacy revisions, same-connection concurrent revision allocation, two-connection transaction blocking and commit order, 205 deliveries across bounded pages, private read/mute events, leave/rejoin delivery removal, tombstones, transaction and batch rollback, microsecond history keys, list filters, invalid limits, and legacy TID history cursors including cross-conversation/private-event exclusion. The authentication suite uses the real compiled AppView verifier; the SQL suite's three-actor fixture is not evidence of JWT authentication on its own.

Direct installed executables were used because the package manager's command launcher attempted an unrelated whole-workspace reinstall after a filtered frozen install. The executed commands are the service package's existing script bodies. No package-manager protection or repository gate was disabled.

## Limits and deployment gates

This is service-level acceptance on the stated base. It does not establish a full mobile/Web user journey, a production backup restore, sustained production-scale write capacity, or a production deployment. Additive initialization and a separate-process replay are covered; operators must still follow the backup/rollback guidance in the service README before rollout.

The upstream AT Protocol merge changes the AppView authentication API and build dependencies. The service boundary and its real-verifier tests must be adapted and rerun on the integrated source before that combined candidate can be accepted. These results must not be relabeled as acceptance of a different source or runtime.
