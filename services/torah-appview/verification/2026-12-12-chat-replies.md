# Message reply verification — 2026-12-12 UTC

## Source and contract

This candidate extends `045a40dd0dc38233c9810ee00eb21b70c71db12a` with durable, private, single-level message replies. Runtime wiring, connection-pool budgets and upstream package sources are unchanged.

| File                        | SHA-256                                                            |
| --------------------------- | ------------------------------------------------------------------ |
| `chat.ts`                   | `8cb063bb8bdc0153330eeae563f81294a94b1a29d4640d08bc2e25b1beb7c0df` |
| `tests/chat-events.test.ts` | `5d31d3b0736cc0bb22018ea3c5654b895af78ef493dcda33e00021845939a424` |
| `package.json`              | `17d324ebef769ca726c69b6705f4fdc40b06dd0f0b1497a4756b1ee52f860a48` |
| `tsconfig.build.json`       | `36dec73c4ae4ed0c245f4479d6d1144d491df5f4754295e519cb01bfa31bb9da` |
| Root `pnpm-lock.yaml`       | `659398d5f9c2a916db949e1b4b42a95667ffcea98976f4a629d4b52072840a54` |

Only the reply target ID is stored. A mutation check and a composite PostgreSQL foreign key bind it to the same conversation. Missing, cross-conversation and caller-hidden targets are rejected before message/acceptance/event changes commit. A later invalid batch item rolls back all earlier writes in that batch.

Each message view hydrates one current caller-visible reply level; it never copies a stored quote body or recursively embeds the target's own reply. Personal hiding, global deletion and account erasure yield a tombstone inside surviving replies. Other actors retain their own permitted view. Account erasure also clears reply pointers on the erased actor's authored messages.

The service now declares its already installed workspace `@atproto/api` dependency directly and uses the pinned input validator/types. The root lockfile changed only by the three-line importer entry for this service. Package versions and resolution entries are unchanged; no install or download ran. At an agreed idle point, a single additive module symlink connected the service to the existing API 0.34.0 build. Other installed entries and compiled package contents remained unchanged. The graph check is recorded in `reply_checks/dependency_graph.json`.

## Actual validation

At 21:29 UTC, all **256 of 256 cases passed** across the four affected service suites. This includes thirteen new reply cases. The executor used Node.js 24.24.0, Vitest 5.1.1 and genuine PostgreSQL 17.12 on loopback with SCRAM-SHA-256. Unread, event and compiled AppView/Bsync runtime tests used three separate task-owned databases. Vitest reported 14.36 seconds; the runner measured 15.02 seconds. The cluster shut down cleanly.

New cases verify send/history/event/last-message/reaction/export reply fidelity; depth exactly one; personal, global and account-deletion tombstones; clearing erased pointers; missing/hidden/cross-conversation target rejection; the composite SQL constraint; malformed references and pinned text/facet limits; rollback of replies and request acceptance in a failed batch; schema upgrade/reinitialization; and replay from a separate Node process using the persisted reference.

Final source/test typecheck, compiled service build and scoped lint passed. Lint retained one inherited `express.json` default-import warning and no errors. Pinned formatting and `git diff --check` passed. No unrelated broad workspace suite was run.

Raw receipt: `reply_checks/acceptance-1797110988681621305.json`. It records the exact source, input-test, build-manifest and lockfile hashes. UTC here is derived from the receipt epoch; Vitest displayed Asia/Hebron local time.

Independent P1 review accepted all eight frozen file hashes and the implementation without a blocking finding. Receipt: `qa_recovery/backend-review/reply-p1-review.json`; SHA-256 `4d82f61ebe5f48d5894e3ef93dbd20d0eba48d5ed97264a4f8c2241f180fff76`. QA reused the real execution receipt rather than rerunning the suite.

## Remaining gates

This establishes isolated service persistence, validation, transaction/privacy semantics and the stated compiled-runtime checks. It does not establish the complete PDS/Web/native reply journey, public HTTPS chat discovery, remote CI, a Docker image, production deployment or production restore.

Shared-post-only input and upstream embed view hydration remain the next increment. The existing nonempty-text guard still rejects an embed-only send in this candidate; this receipt does not claim that feature is complete. No group-chat feature or public-network fallback was added.

A feature-preserving rollback must retain reply validation/presentation. The previous request-aware candidate does not expose copied reply bodies because none are stored, but loses reply presentation. Existing request-consent, hidden-message and deleted-account guards remain mandatory for privacy-safe rollout/rollback, and backups must retain the related chat tables together.
