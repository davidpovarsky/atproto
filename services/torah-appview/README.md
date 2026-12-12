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

The existing chat tables represent accepted conversations without request,
lock, or pending join-request state. Therefore `unreadRequestConvos` is zero.
Accepted counts use unread incoming messages, exclude muted conversations,
honor `includeGroupChats`, exclude unavailable or blocked direct peers
(including bidirectional list blocks), and cap at 100.

Read markers belong to the same conversation and retain their position when
a read message is deleted. Batch membership is checked before any message
is written. Every batch commits its messages and event deliveries together.

`updateAllRead` advances the caller's read markers to each conversation's latest
visible message, including muted conversations, in one transaction. It returns
the number of markers actually advanced and emits private read events. Repeating
the operation without new activity returns zero. Request status returns zero
under the same accepted-only storage model; it does not implement message requests.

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
deleted messages; list filters retain the accepted-only model. New activity may
move a conversation ahead of an existing list cursor, and the event stream lets
clients refresh those changes.

Unread list filtering uses the same incoming-message/read-marker ordering as the
conversation view and includes muted conversations with unread messages. The
legacy model contains no locked state, so locked-list filters return an empty
page; `unlocked` returns the existing memberships. Cursors cannot move between
different kind, read-state or lock-state filters.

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

## Direct conversation availability

`getConvoAvailability` only reads existing data. It returns an existing direct
conversation when present and never creates one. New chats honor the recipient's
indexed `chat.bsky.actor.declaration/self`: missing declarations default to
`following`, requiring the recipient to follow the sender. Invalid or unknown
settings do not enable messages. Creation and sending enforce the same policy.

Existing accepted direct conversations remain usable after incoming-message
settings change, while unavailable actors and blocks in either direction still
prevent sending. The existing service has no group-creation implementation:
`getStatus` reports the current schema with `canCreateGroups: false` and
`groupMemberLimit: 0`, and `getConvoForMembers` only creates direct chats.
Existing group membership records are preserved.

New direct pairs use a full SHA256 identifier of the sorted, JSON-encoded DIDs;
legacy conversation IDs are reused. Conversation and membership creation are
atomic with their begin event inside the chat mutation transaction. The existing
primary key also prevents duplicate pairs. Identifiers do not grant access: every conversation access
still requires verified membership. Request-list queries return an empty list
because the legacy tables contain accepted memberships only. Direct/group list
filters use actual membership counts, so direct-only clients do not receive groups.

## Verification

Run from `services/torah-appview` after building workspace dependencies:

```sh
pnpm test:unit
TORAH_CHAT_TEST_DATABASE_URL=postgresql://user:password@127.0.0.1:15432/chat_test pnpm test tests/chat-unread-counts.test.ts
TORAH_CHAT_EVENTS_TEST_DATABASE_URL=postgresql://user:password@127.0.0.1:15432/torah_chat_events_test pnpm test tests/chat-events.test.ts
TORAH_APPVIEW_RUNTIME_TEST_DATABASE_URL=postgresql://user:password@127.0.0.1:15432/torah_appview_runtime_test pnpm test tests/runtime.test.ts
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

The runtime suite needs a third empty loopback database. It runs the actual
AppView and bsync migrations, starts the compiled service on ephemeral ports,
checks health and authenticated chat, and proves notification read-state writes
reach PostgreSQL through authenticated bsync and the local dataplane. It also
checks that an invalid internal key cannot write. Its declared repository source
is an empty local fixture: this suite does not certify firehose content ingestion.
The dedicated CI workflow creates all three separate databases.

This package is intentionally excluded from the root Vitest unit workspace:
its complete suite requires PostgreSQL, but no Redis service.
