# Torah AppView chat runtime

The chat router uses the AppView's scoped verifier: GET/HEAD use `standardRead`,
and mutations use `standardWriteService`. It requires an authenticated account,
the configured audience, and the exact requested lexicon method. Direct PDS
service JWTs remain supported. The shared adapter also checks the original
verified service-token issuer, preserving chat's account-only policy when the
upstream verifier normalizes a labeler/service fragment to a bare DID. Insufficient
scope returns 403; invalid authentication returns 401. Public AppView routes pass
through the chat router.

## Service audience

Set `TORAH_APPVIEW_CHAT_DID` to the bare DID advertising `#bsky_chat`.
When unset it defaults to the `did:web` identity derived from
`TORAH_APPVIEW_PUBLIC_URL`'s host. For the current deployment:

```text
TORAH_APPVIEW_CHAT_DID=did:web:appview-130-110-238-163.nip.io
```

The client's proxy header appends `#bsky_chat`; the JWT audience does not.
The AppView's primary signing-key DID remains a valid audience.
Issuer signing keys are resolved through the AppView dataplane; a static
PDS public-key environment variable is not an authentication mechanism.

The container starts `node --enable-source-maps dist/index.js` on Node 24.22.2,
matching the integrated upstream image baseline. Corepack uses the repository's
pinned pnpm 12.16.1, installation is frozen, and required tooling and codegen run
before the service build. Local imports retain `.ts` extensions for source
execution; the compiler rewrites them in `dist`.

## Integrated service lifecycle

`startTorahAppView` owns the database, local dataplane, bsync, AppView and their
subscriptions. Its disposable stack closes acquired resources even when startup
fails. The executable installs shutdown handlers and disposes the same runtime.
Chat uses a separate four-connection pool in the same database/schema. The local
AppView/dataplane pool allows ten connections and bsync allows five: the runtime
therefore configures at most nineteen connections, excluding independent
operator/admin clients. The separate chat pool prevents held export snapshots
from exhausting the pool needed to hydrate shared posts.

Bsync's new notification fanout is connected to the AppView's real local
dataplane client before the AppView accepts traffic. The configured empty list
of external bsync dataplanes does not mean an empty runtime fanout: the local
client is supplied explicitly, using the same wiring as the upstream service
constellation. It retains the local HTTP/1.1 transport and required bsync API key;
no external dataplane or relaxed TLS verification is introduced.

The new notification query bounds use upstream defaults (300 minimum raw items,
3,000 maximum raw items, three fetches, and ten groups with related views).
The official-network feed-generator DID set is empty for this independent
deployment, preserving the maintained local feed path.

## Push registration capability

Push registration is available only when an operator explicitly configures the
existing upstream Courier integration. With no Courier, authenticated
`app.bsky.notification.registerPush` and `unregisterPush` requests return HTTP
501 with the standard `MethodNotImplemented` error and `Cache-Control: no-store`.
The unavailable path still validates the pinned input and account write scope;
it neither acknowledges a registration nor stores or forwards the supplied
token. It has no default public delivery destination.

The executable reads the upstream settings `BSKY_COURIER_URL`, optional
`BSKY_COURIER_API_KEY`, and `BSKY_COURIER_HTTP_VERSION` (`2` by default, or
`1.1` for an explicitly configured HTTP/1.1 service). Programmatic startup uses
the equivalent `courier` option. An HTTP(S) URL may include a path prefix, but
embedded credentials, query parameters and fragments are rejected without
reflecting configuration values. Use a project-owned, operator-managed endpoint;
HTTP supports a trusted internal transport, while HTTPS retains certificate
verification. This wrapper does not expose `BSKY_COURIER_IGNORE_BAD_TLS`.

When Courier is configured, both requests pass through to the unchanged
upstream handlers and official Connect client. They retain signed method scope,
the `serviceDid`/JWT audience match, supported platform validation, application
ID, age restriction, Courier authentication and failure behavior. No new
notification provider, retry scheduler or token database is introduced here.
Removing Courier configuration and restarting restores the explicit refusal; it
does not revoke tokens already held by a previously configured Courier.

A successful registration acknowledges only Courier's registration operation.
It does not establish device authorization, APNs/FCM delivery, signing capability
or notification arrival. Those require separate authorized provider
configuration and real-device acceptance. Local checks use synthetic tokens and
an isolated official-protocol registration receiver that cannot send a push.

## Avatar thumbnail compatibility

The current client requests `/img/avatar_thumbnail/plain/<did>/<cid>`, while
the installed AppView image processor exposes the `avatar` preset.
A service-local middleware aliases that exact prefix for GET and HEAD before
the existing image route. It preserves the remaining URL and original request
URL, and leaves other methods, paths, and chat authentication unchanged.

The alias reuses the existing avatar rendering preset and cache; it does not
introduce a new 100-pixel thumbnail encoder. Existing format, DID, CID, blob
takedown, and content verification still run through the upstream image route.
No redirect, new blob fetcher, or public-network fallback is added.

## Unread counts

Each membership has its own accepted or request status. Both unread counts use
visible incoming messages, exclude muted conversations, honor `includeGroupChats`,
and exclude unavailable or blocked direct peers (including bidirectional list
blocks). Accepted and request counts are calculated separately and each caps at
100; they are not message counts or fabricated request placeholders.

Read markers belong to the same conversation and retain their position when
a read message is deleted. Batch membership is checked before any message
is written. Every batch commits its messages and event deliveries together.

`updateAllRead` advances the caller's read markers to each conversation's latest
visible message, including muted conversations, in one transaction. It returns
the number of markers actually advanced and emits private read events. Repeating
the operation without new activity returns zero. An optional accepted/request
status selects only that inbox. Reading a request never accepts it.

## Event delivery and reconnect

`getLog` exposes a durable stream for the verified caller. Calling without a
cursor returns an empty page and the actor's latest delivery revision, or the
stable zero TID `2222222222222` when there have been no deliveries. Later calls
return up to 100 events in ascending revision order. A client can reconnect by
resuming after the last event revision it processed; replaying the same cursor
returns the same committed events while the membership remains valid.

Event and conversation revisions use the same sortable TID namespace. A singleton
PostgreSQL head row is locked for the entire mutation transaction, including the
commit. This serializes revision allocation and commit visibility across workers,
preventing a polling client from advancing past an earlier uncommitted event.
The stored head also preserves order after process restarts or clock regression.
Startup raises it to at least the latest valid legacy message/conversation
revision, without lowering an existing head.

Conversation creation and messages deliver to every member, including the sender
for another-client synchronization. Read, mute, unmute and leave events deliver
only to the actor whose state changed. Events store message references, so reads
hydrate the current message or deleted-message view without copying message text
into another history table. Log reads require current membership except for the
caller's own content-free leave marker. Leaving removes that actor's older
deliveries for the conversation before recording the marker.

The additive startup migration creates `chat_log_head`, `chat_event` and
`chat_event_recipient`, plus pagination indexes. It does not invent historical
events for pre-migration activity; clients obtain existing state from conversation
and message queries. A rollback to a runtime without event writes leaves these
tables intact but interrupts event completeness, so clients must refetch state
when restoring the event-aware runtime. No automatic retention or cleanup job is
installed. Backups must include all chat tables together.

The head lock deliberately favors correct ordering over concurrent writer
throughput. Capacity validation must include this changed chat write path before
production rollout; historical read-only or synthetic load receipts do not prove
its write capacity.

## Private deletion and reactions

`deleteMessageForSelf` stores an actor-specific hidden-message marker and a private
delete event in the same transaction. History, last-message views and unread
calculations exclude the message for that actor. Replaying earlier create, read
or reaction events hydrates a deleted-message view without its text, facets,
embed or reactions. Other members retain their original view. Repeated deletion
returns the same tombstone without another delivery. This is server-side
visibility removal for one actor; it does not recall copies already received by
other clients or delete the peer's message record.

Reactions are durable rows keyed by message, actor and emoji. The service accepts
one RGI emoji grapheme of at most 64 UTF-8 bytes and at most five reactions per
actor per message, matching the current client limit. Adds and removals are
idempotent and only affect the caller's reaction. Adding enforces the existing
active-account, accepted-chat and block policy; removing one's own reaction
remains possible after a block. Reactions on messages hidden from the caller are
rejected.

Reaction events retain the changed reaction's metadata and hydrate the current
message view. They go only to current members who have not hidden the message.
The original message revision and timestamp never change, preserving message
ordering and the native client's initial-history revision boundary.

Startup adds `chat_message_hidden` and `chat_reaction`, then extends the existing
event constraints and nullable reaction metadata columns once. It preserves old
deliveries and message records. Back up these tables together with all existing
chat tables. After actor-only deletions have been accepted, a runtime older than
this migration is **not a privacy-safe rollback**: it does not consult the hidden
markers and can expose the actor's removed content again. A rollback plan must
retain these visibility rules or stop chat access while a forward fix is applied.

## Message and conversation pagination

`getMessages` and `listConvos` accept limits from 1 to 100, defaulting to 50. They
return a cursor only when another row exists beyond the current page. Cursors
bind to the actor, conversation or list filter, and preserve PostgreSQL timestamp
microseconds plus the ID tie-breaker. History is ordered newest first and omits
deleted messages; list filters select accepted, request or all statuses. New activity may
move a conversation ahead of an existing list cursor, and the event stream lets
clients refresh those changes.

Unread list filtering uses the same incoming-message/read-marker ordering as the
conversation view and includes muted conversations with unread messages. The
legacy model contains no locked state, so locked-list filters return an empty
page; `unlocked` returns the existing memberships. Cursors cannot move between
different kind, read-state, lock-state or membership-status filters. Cursors from
the older accepted-only runtime can continue accepted/all views, but not the new
request-only view. New cursors always include their status scope.

Existing clients may receive a log event before their first history request and
send that event's raw TID as the history cursor. This is accepted only when the
event belongs to this conversation and was delivered to the current caller.
History then includes messages preceding that event, including when the first
event was a read or mute action. Returned cursors remain scoped opaque values and
retain the revision boundary on subsequent pages. A raw TID from another
conversation or another actor's private event is not a valid history cursor.

`getConvoMembers` requires current membership and returns 1–100 members (default
50), ordered by DID with a scoped keyset cursor. Cursors cannot be reused by a
different actor or conversation. Member profiles reflect the indexed actor's
handle and availability; the method does not enable group creation.

## Replies to messages

Message inputs are validated against the pinned upstream Lexicons, including
text/grapheme limits, facet structure and reply-reference shape. A reply stores
only its target message ID. Both the mutation check and a composite PostgreSQL
foreign key require the target to belong to the same conversation. Missing,
cross-conversation and caller-hidden targets return `ReplyTargetNotFound` before
any acceptance, message or delivery can commit. A later invalid batch item rolls
back earlier replies and request transitions in that batch.

Send responses, history, last-message views, durable events, reaction responses
and account exports hydrate exactly one reply level for the current viewer.
The target's own reply is never nested again. Hiding a target for one actor turns
that actor's nested view into a tombstone without changing the peer's view.
Globally deleted targets and deleted-account messages likewise yield tombstones,
without text, facets, embed, reactions or another reply. Account erasure also
clears reply pointers on the erased actor's own authored messages.

Startup adds the nullable reference, its same-conversation constraint and the
supporting unique index without synthesizing replies for old messages. No copied
quote body is stored, so later read/replay cannot resurrect removed target text.
An older runtime drops reply presentation and validation; a feature-preserving
rollback must retain these rules together with the existing request/deletion
privacy guards. Shared-post views use the current-viewer presentation described below.

## Shared posts in messages

A message may contain an empty string with a valid `app.bsky.embed.record`
reference to an `app.bsky.feed.post`. The pinned Lexicon validates its URI/CID
and input structure. Unsupported group join-link embeds and references to other
collections are rejected; this does not enable group chats. The database stores
only the original strong reference, never a copied post body or hydrated view.

All message return paths, including one-level replies, event replay, conversation
lists, reactions and JSONL export, hydrate a real record view through this
network's existing AppView. The official hydrator and views apply the current
viewer's blocks, takedowns, labels and indexed profile/post metadata. A blocked
post returns the standard blocked view; an unavailable post returns not-found.
Legacy cached embed views contribute only an identifiable URI and are hydrated
again: their stored body, author or visibility state is never trusted. Unsupported
legacy embed shapes are omitted from presentation without deleting stored data.

Hydration uses only the local dataplane. Handle resolution uses its indexed
handle map, and external hydration is disabled. Standard metadata already present
in an indexed post, such as a Sefaria source card, remains in its view; fetching
that card from a public service is not part of chat presentation. Every request
has a bounded cache of at most 256 views; pages contain at most 200 unique post
references and hydrate serial chunks of at most 25. Subsequent requests re-read
current visibility rather than reusing another request's cache.

Send and batch-send prepare the required views before acquiring the mutation-head
lock. They then recheck membership, incoming policy and reply-target visibility
inside the existing transaction. Preparation failure commits no message or
request acceptance; a later retry hydrates again. This is not an exactly-once
send guarantee after a committed response is lost: the protocol supplies no
client idempotency key. The final transaction still serializes revision allocation
and all delivery writes. Other returned views are hydrated after their mutation
transaction releases its connections.

Export keeps its chat snapshot in the separate chat pool while presentation uses
the AppView/dataplane pool. Message membership/body pages reflect the export
snapshot; shared-post views reflect the current AppView data observed while
presenting each page. A per-request instance of the official hydrator attaches
the response/export cancellation signal and a fifteen-second RPC deadline.
Disconnecting releases the export's checked-out chat client without waiting for
held dataplane connections. SQL work already queued inside the upstream RPC
server may drain only when its pool slots become available; cancelling the RPC
is not a promise to cancel an already submitted PostgreSQL query.

Older binaries without this presentation path cannot faithfully display embed-only
messages and may return raw stored input in place of a view. A feature-preserving
rollback must retain shared-post presentation, reply support and all existing
request/deletion privacy guards. No new schema migration is required by this
increment; backups still need all chat and indexed AppView state together.

## Direct conversation availability

`getConvoAvailability` only reads existing data. It returns an existing direct
conversation when present and never creates one. New chats honor the recipient's
indexed `chat.bsky.actor.declaration/self`: missing declarations default to
`following`, requiring the recipient to follow the sender. Invalid or unknown
settings do not enable messages. Creation and sending enforce the same policy.

A direct conversation remains usable after incoming-message settings change only
if the recipient has accepted it. Opening an empty pair does not confer that
consent; pending recipients still apply their current incoming-message policy.
Unavailable actors and blocks in either direction always prevent sending. The existing service has no group-creation implementation:
`getStatus` reports the current schema with `canCreateGroups: false` and
`groupMemberLimit: 0`, and `getConvoForMembers` only creates direct chats.
Existing group membership records are preserved.

New direct pairs use a full SHA256 identifier of the sorted, JSON-encoded DIDs;
legacy conversation IDs are reused. Conversation and membership creation are
atomic with their begin event inside the chat mutation transaction. The existing
primary key also prevents duplicate pairs. Identifiers do not grant access: every
conversation access still requires verified membership. Direct/group list filters
use actual membership counts, so direct-only clients do not receive groups.

## Direct conversation requests

Startup adds an indexed membership status and preserves all pre-existing
memberships as accepted. New direct pairs begin with both members in request
state, matching the client's empty-composer behavior. A pair does not appear in
the request inbox until there is an incoming message visible to its viewer.
`listConvoRequests` returns real direct conversation views with the union type
required by the pinned Lexicon, bounded keyset pages and actor-scoped cursors.
It does not create group join requests or enable group creation.

Sending the first message accepts only the sender, in the same transaction as
the message and all deliveries. Replying accepts a pending recipient in the same
way. `acceptConvo` explicitly accepts only the caller and returns the transition's
TID; an already accepted membership returns an empty object without another
revision. Acceptance emits a private `logAcceptConvo`, does not mark messages read,
and remains compatible with the client's event-before-history cursor. A failed
message, batch or event delivery rolls back the acceptance as well.

A caller may decline a request through the existing leave operation. It removes
the caller's membership and old deliveries; a later re-invitation must again
satisfy the recipient's incoming policy. JSONL export includes owned empty pending
memberships as well as visible request messages, even though empty pending pairs
are suppressed in inbox lists. Its internal pagination has a distinct export
scope and cannot be selected by a public list query.

After request states are written, an older accepted-only runtime is **not a safe
rollback**: it ignores the recipient's pending state and treats opening a pair as
permission to continue sending. Rollback must preserve the status/consent guards
and deletion visibility rules, or stop chat access while a forward fix is applied.

## Chat account deletion and export

`chat.bsky.actor.deleteAccount` applies to the verified caller only. One chat
transaction records the disabled account, erases every authored message's text,
facets and embed, removes its reactions, and records the peer-facing tombstone
and reaction-removal events. It also removes the actor's delivery inbox,
notification preferences and hidden-message markers and clears private read and
mute state. A failed delivery rolls the complete operation back.

The minimal disabled-account marker and conversation member references remain.
Direct conversation membership is immutable in the Lexicon, and peers keep their
own message history. The deleted actor cannot access that history or write new
chat state. Its member profile becomes unavailable, it receives no subsequent
event deliveries, and peers cannot send new direct messages to it. Status and
idempotent deletion retry remain available so the app can finish its separate
PDS account-deletion request. This endpoint does not delete the PDS account or
recall copies already downloaded by clients. A failed later PDS deletion does
not reverse chat erasure.

`exportAccountData` returns actual UTF-8 `application/jsonl` bytes with no-store
cache headers. Format version 1 contains a metadata line identifying the caller,
the caller's preferences, one conversation line per current membership, message
lines with their conversation IDs, and a final completion line counting preceding
records. Message and conversation views follow the pinned Lexicons. Hidden,
globally deleted, left-conversation and unrelated-conversation content is omitted;
other members' private preference/read/mute state is not exported.

Export uses a repeatable-read, read-only snapshot and pages at most 100
conversations or messages at a time. It respects response backpressure and does
not hold the chat mutation-head lock. Disconnects and the two-minute export
deadline close the read transaction; individual statements and idle transactions
also have bounded timeouts. Connections acquired after a disconnect are released
immediately, and an asynchronous database connection failure aborts the stream
and discards that connection. An interrupted stream has no completion record and
must be retried. The snapshot represents content visible when export began;
subsequent writes do not change its pages.

Account tombstones, private-deletion markers and their guards must survive any
rollback or restore. Running older code that ignores them, or restoring an older
database without reconciling later deletions, can expose removed content again.

## Local moderation report receipts

`POST /xrpc/com.atproto.moderation.createReport` accepts a real authenticated
report and commits a private local receipt. It reuses the existing account-only
write verifier, requiring the configured audience and this exact method. A
correctly signed remote account absent from the local actor index cannot use the
inbox. Indexed inactive actors may still report; inactivity alone does not remove
the ability to report abuse.

| Subject `$type`                   | Required fields               | Local acceptance check                                                                                                                                       |
| --------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `com.atproto.admin.defs#repoRef`  | `did`                         | Account exists in the local actor index.                                                                                                                     |
| `com.atproto.repo.strongRef`      | `uri`, `cid`                  | The exact URI and CID exist in the local record index.                                                                                                       |
| `chat.bsky.convo.defs#messageRef` | `did`, `convoId`, `messageId` | Caller is a current member with an enabled chat account; message belongs to that conversation and sender, is not deleted, and is not hidden for this caller. |
| `chat.bsky.convo.defs#convoRef`   | `did`, `convoId`              | Caller has the same current access, and the referenced DID is a member of that conversation.                                                                 |

The endpoint validates the pinned input schema and explicitly validates chat's
open-union arms. Unknown subject types are rejected. It stores only normalized
reference fields, the submitted reason/tool metadata, the verified reporter DID
and the database timestamp. It does not copy a post/message body, accept a client
claim about `reportedBy`, forward to another service, or expose public report
listing. A short shared chat-head lock serializes private-target checks with
hiding, leaving and account-erasure mutations, without advancing chat revisions.

The new `torah_report` table belongs to this service. Upstream's separate legacy
`moderation_report` and resolution tables, including historical rows, are left
untouched. Reinitialization preserves both sets of records. A receipt remains
after its indexed subject is deleted so its reference and submitted reason can
be reviewed. No automatic retention/purge job or staff-review/action API is added
by this endpoint; storage is not a claim that a moderator has reviewed a report.

Successful output is the pinned object `{id, reasonType, reason?, subject,
reportedBy, createdAt}` with `Cache-Control: no-store`, returned only after
transaction commit. IDs are positive JSON-safe integers. Unsupported subject
types return 400 `UnsupportedSubject`; an absent account or exact record/CID
returns 400 `SubjectNotFound`. Unavailable private targets use one generic 403
`Forbidden` response. Authentication retains the verifier's 401/403 errors.
Malformed inputs return 400, an oversized JSON body returns 413 (100 KiB limit),
and a database failure returns an error without a false receipt. GET is not a
supported report mutation. A transport failure after a committed response can
still require reconciliation; the protocol has no client idempotency key.

The existing moderation identity is `runtime.appview.ctx.cfg.modServiceDid`,
currently derived from `Secp256k1Keypair.import(TORAH_APPVIEW_SIGNING_KEY).did()`.
There is no new production identity, invented labeler profile, DID-document
publication or separate moderator setting in this change. Cohosted clients may
use the already configured AppView service route and its accepted audience.
An explicit `#atproto_labeler` discovery route is a separate deployment concern:
the PDS only special-cases its exact configured `#bsky_appview` target, and its
report handler retains protected outbound fetching. This receipt does not claim
that public discovery or the complete PDS/Web/native reporting journey passed.

Backups must include `torah_report` alongside the prior tables. Rolling back to
an older service leaves rows intact but removes report acceptance; it must not be
presented as a functioning moderation inbox. Existing chat privacy guards remain
mandatory during any rollback.

## Private reporter receipt inbox

The local `tools.ozone.inbox.listReports` and `getReport` methods return only
receipts submitted by the authenticated, locally indexed account. The existing
AppView read verifier checks the signed method/audience; `updateSeen` requires
its write-service scope. A different `did` preview is forbidden. A foreign ID
and a missing ID share the canonical `NotFound` response. No staff role or
moderator access is inferred from a service token.

Each view carries the existing local service DID, original receipt ID, submitted
reason, normalized subject reference and database creation time. Local receipts
are immutable and unresolved, so `status` is `pending` and `updatedAt` equals
`createdAt`. No resolution, enforcement action, account status or copied content
is fabricated. A caller may still read its own historical reference after the
subject is removed or its chat membership ends; this never rehydrates the target
or exposes a message/post body. Extra fields in an older stored reference are
stripped from presentation.

Pages accept the pinned `all`, `pending`, `resolved` and `unread` filters and
created/updated ascending/descending sorts. A resolved filter is empty because
no resolution model has written such a state. Limits are 1–100, default 50, with
the upstream integer-query decoder retained. Opaque keysets bind the verified
actor, filter and sort, preserving PostgreSQL microseconds and the receipt ID.
Current read state is evaluated for each request; marking a page read can remove
it from a later unread-filtered request.

`updateSeen` supports only the `reports` section. It stores the caller's actual
read watermark in the additive `torah_inbox_seen` table, clamps a requested
future time to database time, and never regresses an existing marker. Concurrent
updates serialize through the row upsert. Mixed unsupported sections fail before
any state is written; database failures roll back. The response follows commit.
These methods use the existing four-connection chat pool; runtime capacity stays
19 connections. Back up seen state with `torah_report` and the other service
schemas. Older binaries preserve these rows but do not expose the inbox or read
state; they are not a feature-preserving rollback.

An unread receipt filter is distinct from inbox notification delivery. Upstream's
notification count depends on real resolution/reopen/action events. This service
has no such event ledger, so `getUnreadCount`, notification preferences,
actioned-subject/account status and appeal methods return typed 501
`MethodNotImplemented`. A submitted report is not counted as a moderator event,
and these methods never return a fabricated count or action success. All inbox
responses are private/no-store at this service. No public transport, staff review,
notification delivery or complete client journey is implied by this capability.

## Chat notification preferences

The authenticated `chat.bsky.notification.getPreferences` and `putPreferences`
methods persist separate `chat` and `chatRequest` preferences for the caller.
Each contains `include` (`all` or `follows`) and a boolean `push`. Unset preferences
default to `all`/`true`; omitted categories in an update retain their current
values. Concurrent partial updates are serialized with account deletion, so a
late settings write cannot recreate deleted account state.

These methods implement durable settings storage. The service still has no chat
push-delivery worker, so saving a preference is not proof of APNs/web push delivery
or enforcement by a downstream delivery service. That integration remains a
separate acceptance gate. Incoming-message permissions remain the separately
indexed `chat.bsky.actor.declaration` record written to the user's PDS.

## Verification

Run from `services/torah-appview` after building workspace dependencies:

```sh
pnpm test:unit
TORAH_CHAT_TEST_DATABASE_URL=postgresql://user:password@127.0.0.1:15432/chat_test pnpm test tests/chat-unread-counts.test.ts
TORAH_CHAT_EVENTS_TEST_DATABASE_URL=postgresql://user:password@127.0.0.1:15432/torah_chat_events_test pnpm test tests/chat-events.test.ts
TORAH_APPVIEW_RUNTIME_TEST_DATABASE_URL=postgresql://user:password@127.0.0.1:15432/torah_appview_runtime_test pnpm test tests/runtime.test.ts
TORAH_REPORT_TEST_DATABASE_URL=postgresql://user:password@127.0.0.1:15432/torah_report_test pnpm test tests/reports.test.ts
TORAH_INBOX_TEST_DATABASE_URL=postgresql://user:password@127.0.0.1:15432/torah_inbox_test pnpm test tests/inbox.test.ts
pnpm run verify:types
```

The security suite executes the installed AppView's compiled AuthVerifier
with real P256 and Secp256k1 signatures and a fixture identity-key resolver.
The SQL suite requires an isolated empty PostgreSQL database. It refuses an
existing `torah_appview` schema and creates its fixtures inside transactions
that are rolled back. Missing database configuration fails the SQL suite.
No production credentials or message content are needed.

The event suite uses a different empty loopback database because it verifies real
commits through multiple connections and a separate router process. It creates
and removes only its own fixture schema. It checks initialization, replay,
restart persistence, concurrent commit order, page boundaries, membership/private
state delivery, tombstone hydration and rollback of a failed delivery or batch.
Run the two database suites separately or give each its own database.

The lifecycle cases additionally check member pagination, bulk reads, private
deletion across every chat read path, replay of a reaction after deletion,
idempotent and bounded per-actor reactions, legacy history cursors, block and
incoming-message policy, transaction rollback and upgrade of the previous event
schema. Returned views are checked against the pinned upstream Lexicons.

The request cases check empty-pair privacy, first-send and explicit acceptance,
private events, independently capped inbox counts, status-specific bulk reads,
scoped/legacy cursors, migration, decline/re-invitation, export and transaction
rollback. Existing pre-migration regression fixtures remain accepted explicitly.

The reply cases check one-level hydration across all read/return paths, actor-only
visibility, account/global deletion, same-conversation database constraints,
pinned input validation, failed batches, migration and separate-process replay.

The account cases check actor-only erasure, peer preservation, deletion rollback
and retry, preference merge/privacy and concurrent deletion. Export cases check
real JSONL bytes, hidden/left/unrelated content exclusion, a 6,000-message snapshot
while new messages commit, and cleanup after cancellation, an acquisition delayed
past disconnect, and a real PostgreSQL connection failure during backpressure.

The runtime suite needs a third empty loopback database. It runs the actual
AppView and bsync migrations, starts the compiled service on ephemeral ports,
checks health and authenticated chat, and proves notification read-state writes
reach PostgreSQL through authenticated bsync and the local dataplane. It also
checks that an invalid internal key cannot write. Shared-post cases use real
indexed records, SQL and the local HTTP dataplane for views, privacy, deletion,
replay, export, bounded batches and resource contention/cancellation. Their
additional router accepts only fixture-owned header actors; real signed verifier
coverage remains in the separate security suite. The declared repository source
is an empty local fixture: this suite does not certify firehose content ingestion
or the complete PDS chat proxy/client journey.
The dedicated CI workflow creates all five separate databases.

The report suite uses its own empty loopback database and real HTTP requests
with P256/Secp256k1 service tokens verified by the installed AuthVerifier. Its
identity-key resolver is a synthetic fixture, while all report/privacy state is
genuine PostgreSQL. It covers all accepted subject kinds, method/audience/issuer
validation, local actor scope, exact record CIDs, private visibility and a
concurrent hide, bounded input, rollback, legacy-data preservation and persistence
through a separate Node process. The full runtime suite also verifies that the
endpoint is mounted with authentication after real upstream migrations.

The inbox suite uses its own empty loopback database. Each test owns its SQL
schema, pool and HTTP server through a disposable Vitest fixture, including
cleanup after setup failures. Real signed scope, caller privacy, reference-only
views, microsecond keysets, committed read state, concurrent updates, rollback
and new-connection persistence are verified. The compiled runtime suite checks
the mounted routes after real upstream migrations. These fixtures do not stand
in for PDS proxying, Web/Native interaction or moderator operations.

This package is intentionally excluded from the root Vitest unit workspace:
its complete suite requires PostgreSQL, but no Redis service.

## Durable repository subscription

The Torah runtime opts into strict, sequential repository ingestion. Each
complete stream frame must parse and finish its indexing work before the saved
cursor advances. Post/reply, like, repost and follow counts are completed in the
same transaction as their corresponding record mutations. The default upstream
`RepoSubscription` and `Firehose` behavior stays unchanged for other callers.

Checkpoints use the existing `subscription` table, keyed by the exact configured
repository service and `com.atproto.sync.subscribeRepos`. Versioned state is
validated on startup. An existing malformed or unsupported state is rejected;
it is never reset to zero. A first use creates an explicit zero cursor. One
checked-out AppView-pool connection owns a session advisory lock and serializes
checkpoint compare-and-swap updates. A competing local writer is refused.
The cursor exposed by the runtime is the last successful database save, not the
runner's earlier in-memory value. Losing the checkpoint connection stops the
subscription. This is a single-writer arrangement, not distributed fencing.

The runtime still has a maximum of 19 database connections: four for chat, ten
for AppView/dataplane, and five for bsync. The checkpoint lease reserves one of
the ten AppView connections, leaving nine for ordinary AppView work. Startup
cancellation must release a connection acquired after stop/destroy was requested.
Stop/destroy still await the pending pool acquisition; they prevent the late
subscription from starting but do not promise immediate or bounded shutdown
while every pool slot remains unavailable. Tests release the held slot before
awaiting shutdown. Dataplane saturation checks account for the reserved slot.

A parse, index, derived-count or checkpoint failure stops before any later frame
is acknowledged. HTTP `/xrpc/_health` then returns 503 with a recovery-required
indicator; successful health alone does not prove catch-up or snapshot recovery.
An explicit subscription/service restart creates a fresh runner from the saved
cursor. Replaying an already-applied but unacknowledged frame is intentional:
this is at-least-once ingestion, not an exactly-once claim. No automatic skip,
checkpoint deletion, public source fallback or protection bypass is added.

A verifiably empty initial repository sync is accepted. A nonempty or
inconsistent sync, an empty reset inconsistent with indexed state, a `tooBig`
commit, missing requested operation data, an unsupported frame, or an expired
cursor is a recovery-required stop. Full snapshot/expired-window resynchronization
is still an open acceptance gate. Do not force progress by editing or deleting a
checkpoint. An existing deployment must establish its source/checkpoint/backup
alignment and a supported replay window before rollout. Stop the prior writer
before changing binaries; older binaries ignore this checkpoint and failure
boundary and are not an accepted durable-ingestion rollback target.

The existing unauthenticated-commit parser setting is unchanged. This work does
not claim full cryptographic repository-chain validation. The focused strict
parser tests separately exercise actual signed repos through its authenticated
mode, but the Torah runtime does not silently switch modes.

Focused protocol/SQL tests live in
`packages/bsky/tests/durable-subscription.test.ts`. They use the official empty
SQL fixture and an owned loopback stream with real signed repositories, not a
PDS. They cover partial frames, failures and retry, real process termination
before checkpoint commit, connection loss, startup cancellation, local lease
ownership and bounded replay measurements. The integrated runtime suite uses
one shared fixture chain so its health/push and presentation tests cannot open
the same guarded schemas twice. Actual PDS/client integration, production
performance and snapshot recovery remain separate gates.
