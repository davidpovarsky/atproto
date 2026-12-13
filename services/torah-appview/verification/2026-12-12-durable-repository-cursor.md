# Strict repository checkpoint acceptance — 2026-12-12 UTC

## Source and accepted boundary

This increment starts at accepted actor-search source
`3b8e6c9924ef2866dae7c62ece1ae2ae566268fe`. It adds an opt-in whole-frame success
boundary to the existing Firehose/MemoryRunner path and enables it only in the
Torah runtime. Default upstream subscriptions remain nonpersistent and retain
their existing processing mode. Dependency versions, the lockfile, original
compiled graphs and earlier accepted snapshots remain unchanged.

In strict mode the consumer awaits each frame, rejects incomplete parsing,
finishes all record mutations and required derived counts, then saves its cursor.
Post/reply, like, repost and follow count updates occur inside their record SQL
transaction. A frame can contain several record transactions: a crash or later
operation failure may leave earlier records applied, but its cursor remains
unacknowledged and replay handles those already-applied writes. This is an
at-least-once boundary, not a claim that an entire multi-record frame is atomic.

The existing `subscription(service, method, state)` table stores validated,
versioned state. An owned session connection takes a local advisory lease and
uses compare-and-swap on the prior state. The observable cursor changes only
after SQL acknowledges the update. Start/stop/destroy lifetime, checked-out
connection errors and lease release are handled explicitly. That connection is
reserved within the existing AppView maximum of ten, not an added pool; chat's
four and bsync's five keep the total maximum at 19.

Stop/destroy during a pending pool acquisition prevent a late subscription from
starting and release the eventual connection. They still await that acquisition:
the fixtures release the held client before awaiting shutdown. This is not an
immediate-cancellation or bounded-shutdown guarantee while all slots stay busy.

Failures stop ingestion and produce an unhealthy HTTP response. Explicit restart
loads the saved state into a fresh runner. No skip/reset, public source, disabled
protection, new service, scheduler or notification/report delivery is introduced.

## Actual owner evidence

Both runs used Node 24.24.0, Vitest 5.1.1 and real PostgreSQL 17.12 with SCRAM on
loopback. The protocol source is a controlled local stream with actual signed
repositories and CARs, not an actual PDS. Databases, clients and processes are
owned by these fixtures; the SQL fault triggers and terminated child/backend
belong only to their fresh fixture database.

| Receipt start (UTC) | Cohort                                             | Actual result                                                                                                                 |
| ------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 23:42:07            | Initial strict protocol/SQL suite                  | 24/24 pass, 9.81s Vitest / 10.26s test process                                                                                |
| 23:42:07            | Initial selected integrated runtime cases          | Health/restart and push refusal pass; migration case failed the occupied-schema guard because of duplicate fixture-chain ownership (2 pass, 1 fail) |
| 23:47:22            | Focused subscription lifetime/restart/state checks | 9/9 selected pass, 18 deliberately not repeated; 3.53s Vitest / 4.13s test process                                            |
| 23:47:22            | Complete corrected runtime file                    | 13/13 pass, 4.57s Vitest / 4.93s test process                                                                                 |

Each run removed its uniquely named fixture databases and stopped PostgreSQL
cleanly. Before and after both runs, original Sync, Bsky and service output
hashes were unchanged. Product package compilation, focused test typechecking,
scoped lint and formatting passed. Scratch compiler configs resolve existing
installed declarations and emit only to private overlays. No install or shared
module-link mutation was needed.

The initial fixture failure is preserved. Two test chains had independently
opened the same guarded runtime schemas. All runtime tests now use their
existing shared extended chain; the refusal to reuse an occupied schema remains
intact. The source fixture is a valid empty WebSocket subscription, replacing
its earlier HTTP-only 404 placeholder. Saturation checks reserve the real
checkpoint slot and still prove queued hydration, prompt chat-export cleanup
and eventual drainage after the held connections are released.

### Coverage

The 27 distinct new protocol/SQL cases cover normal saved-cursor/offline replay;
failed record, derived-count and checkpoint writes; a partially applied
multi-operation frame; malformed/incomplete/unknown/tooBig/nonempty-sync and
expired-cursor frames; nonincreasing sequences; signed strict parsing; all four
derived-count processors; malformed stored state; local writer exclusion;
connection loss; stop/destroy during pending acquisition; unchanged default
nonpersistent operation; a bounded replay sample; and a real child-process crash
before checkpoint commit. Later frames are explicitly checked as unacknowledged
and unindexed after failure.

The crash case observes the record and counts committed while the checkpoint
statement is paused, sends SIGKILL to its owned Node process, terminates only the
owned paused database backend, then starts a fresh process. The new process
requests the old saved cursor, replays the event and leaves one record and one
count. This does not claim abrupt operating-system/power-loss recovery or
PostgreSQL durability settings beyond this actual test.

The runtime file adds one new health/failure/restart case and revalidates its
existing 12 startup, authentication, bsync, presentation, export and resource
cases under the new pool ownership. The increment therefore adds **28 distinct
cases**, for **379 cumulative affected cases**. This is not a single 27-case,
28-case or 379-case run. The initial 24 and final selected nine overlap in six
cases, and the runtime health/push repeats are not counted twice.

Raw receipts are `acceptance-1797118927165065080.json` and
`acceptance-1797119242028315545.json`, with separate Bsky/runtime logs and Vitest
JSON reports. The initial exact source is retained alongside the final R1
manifest so the observed results remain tied to their actual implementations.

### Small resource comparison

One sample per mode replayed 43 real protocol frames containing 40 posts through
the same owned SQL environment. Legacy/default processing took 252ms and the
strict durable path 302ms. Reported Node user/system CPU was 160.030/43.074ms
and 174.004/21.624ms respectively. Worker RSS after each sample was 309,030,912
and 309,555,200 bytes. Both ended with 40 rows and a count of 40.

These are small in-process measurements including startup, polling and fixture
observation overhead; polling granularity affects the difference. They are not
throughput capacity, p95 latency, a memory-leak result, or a replacement for the
retained long-duration tests. The sequential durable path intentionally bounds
work and trades some concurrency for a precise acknowledgement boundary.

## Explicit remaining gates and rollback

Empty initial sync is checked against the actual canonical empty MST root and
its commit identity/revision. Nonempty or inconsistent sync, an inconsistent
empty reset, tooBig/incomplete operations and expired history stop for recovery.
Full snapshot/expired-window recovery remains **BLOCKED**, not passed by this
checkpoint implementation. Invalid stored state is never silently replaced.

A new actual PDS restart/retry cohort, public TLS, container rollout, production
workload and physical Native acceptance remain separate. The existing runtime
unauthenticated-commit setting is retained; signed parser fixtures do not certify
cryptographic chain validation in deployment. The local session lease is not a
distributed fencing or multiple-writer guarantee. No exactly-once claim is made.

There is no new table migration. A first strict start writes an explicit zero
checkpoint only when no state exists; an existing deployment must establish
its supported replay window and backup/source alignment before rollout. Stop
the previous writer before switching binaries. Older binaries ignore this
checkpoint and failure boundary and are not accepted durable-ingestion rollback
targets. Do not delete or advance a checkpoint to bypass a failed recovery gate.
Repository CI remains externally blocked; its workflow has the focused replay
suite ready, with no settings mutation or repeated dispatch.
