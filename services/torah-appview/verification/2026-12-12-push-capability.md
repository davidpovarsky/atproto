# Explicit push registration capability — 2026-12-12 UTC

## Source and behavior

This increment starts from accepted local-report source
`466007022d76f4fce20e86a8d40681dcc7cc7095`. It changes only the private Torah
service, its shipping manifest, focused tests and documentation; pinned package
versions, the root lockfile, upstream push handlers and prior chat/report storage
remain unchanged.

The manual runtime now forwards explicitly supplied upstream Courier settings.
It has no implicit destination. Invalid configuration fails before runtime
resources open and its error messages contain only setting names. TLS certificate
verification remains enabled. With no Courier client, the two authenticated push
registration procedures return the standard HTTP 501 `MethodNotImplemented`
error. No token is stored or forwarded by this refusal path.

Configured requests pass through to the existing upstream handlers and official
Connect client. Their audience match, platform checks, signed method scope,
application identity, age restriction and Courier failure behavior are retained.
No provider, notification sender or scheduling mechanism is added.

## Actual focused acceptance

The isolated runs used Node 24.24.0, Vitest 5.1.1 and genuine PostgreSQL 17.12
on SCRAM-authenticated loopback. The initial run at **22:46:05 UTC** completed
**33/33 selected cases**, with eleven unrelated runtime cases deliberately
skipped (11.63 seconds in Vitest, 12.16 seconds for the enclosing test process).
A final focused run at **22:56:18 UTC** passed all **12 affected guard/runtime
cases**, including two added route-matching cases (10.35 seconds in Vitest,
10.76 seconds for the enclosing process). Each owned PostgreSQL server stopped
cleanly. Source/build/test typechecking, scoped ESLint and formatting passed.

| Scope                              | Cases | Evidence exercised                                                                                                                                                                                                                           |
| ---------------------------------- | ----: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Explicit operator configuration    |    14 | No URL means no destination; HTTP version/defaults; internal URL prefix; no TLS-bypass option; sanitized configuration errors; failure before resource allocation                                                                            |
| Unavailable registration           |    11 | Both methods return 501 with no-store; real signed account scope; anonymous/wrong method/wrong audience/service-issuer rejection; pinned payload validation and size bound; unrelated routing; upstream case-insensitive route matching      |
| Configured upstream registration   |     9 | Official HTTP/Connect receiver, registration/removal for iOS/Android/Web, both account key algorithms, alternate accepted audience, application ID/age flag/API-key header, invalid target/platform/body rejection, actual receiver failures |
| Integrated runtime without Courier |     1 | Real AppView startup/migrations/dataplane and signed requests to both methods produce 501; Courier is absent and TLS verification remains enabled                                                                                            |

Only the synthetic DID key lookup is substituted in the narrow HTTP fixture.
The runtime test installs one synthetic document in its supported resolver cache
and otherwise traverses its actual local dataplane and scoped verifier. The
official-protocol Courier receiver records synthetic registration requests and
has no device/provider delivery implementation. Its notification method is
guarded and was never called. No real device token, external provider request,
production environment or notification send was used.

Self-review found that the original exact-path guard did not share Express's
case-insensitive route matching. A focused local regression at **22:55:31 UTC**
reproduced a 200 response for the alternate spelling of registration when
Courier was absent (one failed case, one passing unregister case). The guard
now uses the same Express route matching as upstream, without rewriting signed
method claims or changing the configured path. The final targeted run above
closed this defect; the failed receipt remains preserved.

Raw receipts are `acceptance-1797115565584966435.json` (initial 33 pass),
`acceptance-1797116131192055891.json` (one fail/one pass), and
`acceptance-1797116178520138857.json` (final 12 pass), with matching logs, source
hashes and clean database shutdowns. Prior accepted coverage was 304 distinct
affected cases; this increment adds 35 for **339 cumulative cases**. This is not
one full 35-case or 339-case execution. Only guard/runtime tests affected by the
fix were repeated; unchanged configuration, configured-Courier, chat, report and
unread results were reused.

## Configuration and remaining gates

Source/deployment metadata recovery did not establish a project-owned live
Courier/APNs configuration. This means its production presence is **unverified**,
not that production absence has been proven. No secret values were inspected.

Provider authentication, real token registration, APNs/FCM delivery, notification
arrival on a physical device, the PDS/native registration journey, container
acceptance and production rollout remain separate gates. A successful local
registration test does not pass any of them. Repository CI remains externally
blocked; no settings change or repeated dispatch was attempted for this scope.

There is no new SQL migration or token database. Removing the configured Courier
and restarting returns to the explicit refusal but cannot revoke tokens already
held by that Courier. Rolling back to a pre-fix binary restores its misleading
successful response when Courier is absent, so that binary is not an acceptable
push-capability rollback target.
