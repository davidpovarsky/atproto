---
---

Implement private chat account erasure, actual scoped JSONL export and durable
notification preferences. Preserve peer history and make deletion retry safe;
prevent deleted accounts from reading chat or recreating private state. The
private service is released by source commit, without an npm version.
