# Chat lifecycle verification — 2026-12-12

## Source and scope

This candidate extends accepted integrated runtime `437bda03140a40c1b9d982d412e3b76a177060f8`. It changes the private service's chat implementation, focused tests, operating notes and a private changeset. It does not change upstream packages, pinned Lexicons, authentication, the root lockfile, deployment settings or the production database.

| File                        | SHA-256                                                            |
| --------------------------- | ------------------------------------------------------------------ |
| `chat.ts`                   | `a72e2ad4d50aeebcf6019ac0246da3bb2a96b23fd3536d33fd1360eed1e12f25` |
| `chat.security.test.ts`     | `8e57cfa436f0aacdb4d845d49ae2410001d875121d9e515ec2563e61db49c086` |
| `tests/chat-events.test.ts` | `290cd996647454fc6eed38e255f7df7a92f2355e2788c73241560b0b95fefb27` |

Implemented methods are `getConvoMembers`, `updateAllRead`, `deleteMessageForSelf`, `addReaction` and `removeReaction`. They retain verified membership, the accepted-only conversation model, transactional event delivery and existing native history cursors. Actor-only deletion redacts the actor's history, last-message and unread views and replay of prior events; peers retain their message. Reaction writes retain the original message revision and timestamp.

## Executed acceptance

Execution used Linux x86-64, Node.js 24.24.0, installed pnpm 12.16.1 tooling, Vitest 5.1.1 and genuine PostgreSQL 17.12. The task-owned database listened only on loopback with SCRAM-SHA-256 authentication. Separate empty databases isolated unread, event and compiled-runtime fixtures. Every run shut down the database cleanly. Fixtures were synthetic.

| Check                                         | Status                         | Evidence                                                                                                                                                                                                                                                                                                                    |
| --------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Affected service tests                        | PASS after focused corrections | The first four-file run executed 205 cases: 204 passed and one newly written policy expectation failed. The product code was unchanged for both focused reruns below.                                                                                                                                                       |
| Existing accepted-pair versus new-chat policy | PASS                           | The corrected case explicitly checks that a later `allowIncoming=none` preserves existing accepted pairs, denies a new pair, and retains block enforcement. One focused case passed.                                                                                                                                        |
| Prior reaction replay after private deletion  | PASS                           | Independent review requested this extension to an existing case. The focused case passed with synthetic text, facets and embed; create, reaction and deletion replay messages were all Lexicon-valid tombstones without body fields or reactions. Later peer reactions were not delivered to the actor who hid the message. |
| New lifecycle cases                           | PASS                           | Eighteen cases cover member paging/scoped cursors, bulk read counts, private deletion, per-actor reactions and limits, emoji validation, legacy history boundaries, cross-conversation rejection, delivery-failure rollback, privacy policy and schema upgrade.                                                             |
| Authentication coverage                       | PASS                           | The new routes were included in the existing real-verifier invalid/missing-authentication cases. Successful SQL route fixtures use only explicitly assigned synthetic actors; they are not a real PDS client journey.                                                                                                       |
| Actual AppView/Bsync runtime                  | PASS                           | The affected run reused the compiled-runtime suite against this candidate's startup schema and verified the existing isolated runtime/read-state contract.                                                                                                                                                                  |
| Typecheck                                     | PASS                           | `tsc --build tsconfig.json`, exit 0.                                                                                                                                                                                                                                                                                        |
| Focused lint                                  | PASS                           | Exit 0, no errors. One inherited `express.json` default-import warning remains.                                                                                                                                                                                                                                             |
| Formatting and diff check                     | PASS                           | Pinned Prettier and `git diff --check`.                                                                                                                                                                                                                                                                                     |

The first affected execution, at 22:24 UTC, took 11.65 seconds. Its recorded result remains 204 passed and one failed; it has not been rewritten as an all-pass run. The policy case passed at 22:25 UTC in 1.50 seconds. The enhanced privacy case passed at 22:26 UTC in 1.22 seconds. The other cases were not duplicated because their product source and environment were unchanged. The final affected acceptance combines those receipts; it is not a claim that one final all-file invocation ran. The accepted parent’s independent 17-case image compatibility result remains applicable to its unchanged middleware.

Commands from the service directory, with the three dedicated database URLs supplied privately:

```sh
../../node_modules/.bin/vitest run chat.security.test.ts tests/chat-unread-counts.test.ts tests/chat-events.test.ts tests/runtime.test.ts --maxWorkers=2
../../node_modules/.bin/vitest run tests/chat-events.test.ts -t 'retains existing incoming-message' --maxWorkers=2
../../node_modules/.bin/vitest run tests/chat-events.test.ts -t 'hides a message only' --maxWorkers=2
```

The raw receipt identifiers are `acceptance-1797107058939861568.json`, `acceptance-1797107112213411992.json` and `acceptance-1797107203749246111.json`. They include source hashes, commands, duration, loopback database configuration without credentials, and shutdown results.

Independent L2 review matched all six frozen implementation, test and operating-note hashes, found no blocking regression, and accepted the corrected policy case and enhanced deletion-replay case. Its receipt is `lifecycle-l2-review.json`, SHA-256 `60563e538048f047ba3db19878e33c85e7763dafd78ec15c217955627974f302`. There are 205 distinct affected cases, not 207; the two focused runs revisit existing cases. The reviewer did not duplicate execution or claim full-app acceptance.

## Deployment limits and remaining work

The additive migration preserves existing message records and event deliveries and was exercised against the previous event schema and a second initialization. A production backup restore, Docker build, remote CI run, PDS/firehose ingestion, native/Web client acceptance and production write capacity are NOT_RUN for this candidate. The unchanged previous receipts must not be relabeled as those gates.

**An older runtime is not a privacy-safe rollback after this version accepts actor-only deletion writes.** Old code ignores `chat_message_hidden` and can show the removed content to that actor again. Retain the visibility rules in a rollback binary or stop chat access while applying a forward fix. Backups must include every chat table together. No production rollout or rollback was performed here.

Full message requests, group creation, chat notification preferences, chat account deletion/export, metadata accuracy and supported rich embeds/replies remain separate functional gaps. The legacy service still advertises group creation as unavailable and accepted-only request counts; these tests do not certify full chat completion.
