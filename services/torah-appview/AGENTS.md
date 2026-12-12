# Torah AppView runtime

- Production starts the compiled `dist/index.js` on Node 24. Runtime imports retain `.ts` extensions for local source execution; the build rewrites them. Own runtime resources with `AsyncDisposableStack` so failed startup also closes them.
- Use `createChatAuthenticator` for chat: reads require the AppView read verifier and mutations its write-service verifier. Preserve the original verified account issuer before upstream removes service fragments; never grant chat access to a labeler token.
- Bsync notification fanout must contain the local AppView dataplane client before AppView traffic is accepted. An empty fanout acknowledges writes without persisting read state.
- Every chat mutation runs inside `withChatTransaction`. Its head-row lock must remain held until state changes, event deliveries and the transaction commit complete. Do not replace this with an independently allocated database sequence.
- Conversation and event revisions share the sortable TID namespace consumed by the client. Keep the head durable across restarts and upgrades.
- Public events go only to current members; read/mute/leave state goes only to its owner. Store message references in events and hydrate current message/tombstone views. Leaving removes the actor's old deliveries.
- History and conversation pages use scoped keyset cursors that retain PostgreSQL microseconds and the ID tie-breaker. Native clients advance log cursors from each event revision and expect pages of at most 100 events.
- A native client's first history cursor can be a log event TID. Resolve it only through that actor's delivery in that conversation, and retain the before-event revision bound inside subsequent opaque history cursors.
- Actor-only deletion must be applied to history, last-message views, unread calculations and replay of every event kind. Hydrate a tombstone for hidden messages; never copy the body into event metadata. Older runtimes that ignore hidden markers are not safe rollback targets after deletion writes.
- Reaction writes preserve the original message revision and timestamp. Keep add/remove events transactional, exclude hidden-message recipients, enforce existing send privacy on adds, and only remove the caller's own reaction.
- A deleted chat account retains only the marker and peer-required references. Verify that marker at authenticated entry and inside mutations; never recreate private state after deletion. Exclude it from all new event deliveries and keep peer messages intact.
- Export uses a bounded read-only snapshot, never the global chat write-head lock. Honor backpressure, disconnects and database connection errors; emit its completion marker only after all pages and the read transaction complete.
- The chat event integration suite requires its own empty loopback `torah_chat_events_test` database. Do not point it at a deployment or run it concurrently with the unread-count suite against the same database.
- The integrated runtime suite uses a third empty loopback `torah_appview_runtime_test` database. It runs real AppView and bsync migrations and disposes its services before dropping its own schemas.
