---
---

The private, unversioned `torah-appview-service` now persists transactional chat
events and actor-scoped deliveries, and provides bounded keyset pagination for
message history and conversation lists. Deployment is tracked by the service
source commit; this change does not publish or bump an npm package.
