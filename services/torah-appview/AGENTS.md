# Torah AppView runtime

- Runtime imports use explicit `.ts` paths because the container executes source with Node 24; the build rewrites extensions for `dist`.
- Every chat mutation runs inside `withChatTransaction`. Its head-row lock must remain held until state changes, event deliveries and the transaction commit complete. Do not replace this with an independently allocated database sequence.
- Conversation and event revisions share the sortable TID namespace consumed by the client. Keep the head durable across restarts and upgrades.
- Public events go only to current members; read/mute/leave state goes only to its owner. Store message references in events and hydrate current message/tombstone views. Leaving removes the actor's old deliveries.
- History and conversation pages use scoped keyset cursors that retain PostgreSQL microseconds and the ID tie-breaker. Native clients advance log cursors from each event revision and expect pages of at most 100 events.
- A native client's first history cursor can be a log event TID. Resolve it only through that actor's delivery in that conversation, and retain the before-event revision bound inside subsequent opaque history cursors.
- The chat event integration suite requires its own empty loopback `torah_chat_events_test` database. Do not point it at a deployment or run it concurrently with the unread-count suite against the same database.
