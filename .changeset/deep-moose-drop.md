---
"@atproto/bsky": patch
"@atproto/sync": patch
---

Add an opt-in strict repository subscription that accepts complete frames before
saving its durable cursor, stops on unaccepted work, and resumes from its last
saved checkpoint. Complete derived counts inside the indexing transaction in
this mode; preserve the default nonpersistent upstream behavior.
