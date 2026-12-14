# Shared-post message verification — 2026-12-12 UTC

## Source and behavior

This increment extends `c829447e981206ff6dc13e5d34aaabcdca9e92c3`. It accepts an empty-text message with a pinned-Lexicon shared-post strong reference and presents actual current-viewer AppView record views on send, history, replay, conversation/request lists, replies, reactions and account export. Other embed collections and group join links remain unsupported and are rejected before mutation.

| File                    | SHA-256                                                            |
| ----------------------- | ------------------------------------------------------------------ |
| `chat.ts`               | `534bfb2f488de71414bc054e8837f20cfc3d8d2239670201031f41875fe8801b` |
| `chat-embeds.ts`        | `02eaf3bf89b1ad0a02bb20f184a4e67a09b8452d4440c28b5682f49d779625a2` |
| `runtime.ts`            | `d8c07d50c535ddb0c9b650631882c76a7580fc29ee26fefe44ad748a522d7889` |
| `tests/runtime.test.ts` | `d10c006537a6e6487c512969d7423c9a710b4def93253093c16d09e588054810` |
| `package.json`          | `a54c3cff63277247fc07627c946fdb14cd88de1840a1b02a6f088bc52b82f25f` |
| `tsconfig.build.json`   | `dd4ce490fcae511d879186c2d55cdb4be609791e5ee34b9a4d1e6db3363d369f` |
| `pnpm-lock.yaml`        | `659398d5f9c2a916db949e1b4b42a95667ffcea98976f4a629d4b52072840a54` |

The database keeps only the original strong reference. It never stores the prepared view or copied post body. Legacy stored view objects are not trusted: only a schema-valid post URI is reused, then hydrated for the current caller. The official local hydrator/views supply indexed author, CID, text, labels, blocks, takedowns and nested source-card metadata. Missing posts produce a real not-found view. Caller-hidden or erased messages remain tombstones and do not trigger embed presentation.

Hydration disables external hydration, resolves handle URIs through the local indexed handle map, processes at most 200 unique references per page in serial batches of 25, and caps its request-local cache at 256. Standard external-card metadata already in a local record is presentation data, not a network fetch. Independent requests get fresh visibility. Export's chat body/membership pages use its read snapshot while embedded-post views reflect AppView observations during presentation.

Send/batch preparation occurs before the global mutation-head lock. Membership, policy and reply visibility are still checked transactionally, and a failed preparation commits no acceptance, message or delivery. Retrying after preparation failure rehydrates current post state. There is no claim of exactly-once send after a committed HTTP response is lost; the current protocol has no client idempotency key.

## Connection ownership and cancellation

The runtime owns a new four-connection chat pool in the same database/schema, alongside the existing ten-connection AppView/dataplane and five-connection bsync pools. Total configured runtime maximum is nineteen, excluding independent admin clients. This separates a held chat export snapshot from the connections used by official AppView presentation. The disposable runtime closes all pools; no new paid service or external endpoint was introduced.

A request-scoped instance of the same official Hydrator class receives a wrapped RPC client carrying response/export cancellation and a fifteen-second deadline. The shared AppView client is not mutated. The real contention test holds every AppView connection, confirms a hydration query is queued, aborts an export and observes its checked-out chat connection and read transaction release before those held slots open. Upstream SQL already queued inside the RPC server can finish only after pool slots become available; the test releases its owned holders and verifies that pending work drains. RPC cancellation is not presented as guaranteed cancellation of a PostgreSQL query already submitted by upstream.

## Actual execution and corrected failure

The executor used Node.js 24.24.0, Vitest 5.1.1 and PostgreSQL 17.12 on loopback with SCRAM-SHA-256. Unread, event and compiled runtime suites had distinct task-owned databases. Shared-post runtime fixtures ran the actual AppView indexing service, local HTTP dataplane and PostgreSQL; they did not substitute a protocol mock. An extra isolated chat router uses only fixture-owned header actors for presentation tests. The separate unchanged security suite executes the real signed verifier; this does not by itself establish a complete PDS proxy/client journey.

| UTC start | Run                                                                | Result                                       | Receipt                                                  |
| --------- | ------------------------------------------------------------------ | -------------------------------------------- | -------------------------------------------------------- |
| 21:47     | Four affected service suites                                       | 255 PASS / 8 FAIL of 263                     | `shared_post_checks/acceptance-1797112052685303672.json` |
| 21:56     | Shared-post/runtime cases and the corrected transaction-order case | 12 PASS / 0 FAIL; 78 unrelated cases skipped | `shared_post_checks/acceptance-1797112570844626611.json` |

The first run exposed one real ordering regression: a premature send preflight observed a still-uncommitted conversation before the existing head-lock wait. That preflight was removed; authoritative send policy remains inside the transaction, and the original cross-connection ordering case now passes. Seven new runtime cases initially stopped at the strict existing-schema guard because two derived file-fixture families started separate runtimes on the same test database. The fixture families now share the one owned runtime; the schema guard was not weakened. Both failure and correction receipts are retained.

The final focused run took 10.72 seconds in Vitest (11.15 seconds in the runner) and shut PostgreSQL down cleanly. It covers all eight new shared-post cases, three runtime baseline cases and the corrected existing ordering case. Combined with the unchanged passing cases in the initial run, **264 distinct affected cases are covered cumulatively**. This is not described as a single all-264 passing run, and the overlap is not counted twice.

New coverage includes embed-only input and pinned output shapes; original strong-reference storage; sender/peer history, replay and conversation/request views; Hebrew post/source-card metadata; one-level embedded replies, private tombstones, reaction returns and JSONL export; current caller blocks and takedowns; rejection of cached body/visibility claims; missing/invalid/unsupported input; preparation-failure rollback; actual indexed post deletion before a successful retry returning fresh not-found; a 100-item batch and two bounded history pages; export with the other three chat connections held; and abort cleanup with all ten dataplane connections held.

Source/test typecheck, compiled build, scoped lint, formatting and `git diff --check` passed. Lint retained one inherited `express.json` import warning and no errors. No new dependency, install, root lockfile change, broad workspace test or duplicate baseline run was introduced. Package files/build manifests include the new presentation module.

Independent S1 review accepted the exact ten-file frozen manifest with no unresolved blocking source finding. QA reviewed the official hydrator/cancellation proxy, viewer moderation and tombstones, bounded cache, preparation before the mutation head with transactional policy rechecks, raw-reference storage, separate pool ownership and abort cleanup. It reused the actual receipts without rerunning tests. Receipt: `qa_recovery/backend-review/shared-post-s1-review.json`; SHA-256 `7d524be3cbae017c8cfff95382f95a6571a7ab2e3888b177128c1691274b0474`.

## Remaining gates and rollout constraints

These receipts establish the stated isolated service/SQL/indexing/presentation behavior. They do not establish public HTTPS/DID discovery, exact production `#bsky_chat` proxy transport, the complete Web/native shared-post journey, remote CI, a container image, production deployment, load capacity or production restore. The broader project tracks these gates separately. This increment adds no group-chat functionality or push worker.

There is no schema migration beyond the accepted base. A feature-preserving rollback must keep this presentation path so embed-only messages retain their content, plus the prior reply/request/deletion protections. An older binary may emit raw stored embed input rather than valid views; it is not a complete feature-compatible rollback. Backups must preserve chat and indexed AppView state together. Canonical remote Actions remains externally blocked; local receipts do not replace that deployment gate.
