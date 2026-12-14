# Integrated upstream runtime verification — 2026-12-12

## Candidate provenance

The runtime adaptation is based on `5d7e14ab10a5a635d1b24d3c6249508bfa36ad05`. Its history includes combined merge `79de71337477eb986f2bc1dfbe86fb2206aaae84`, the official-source merge `8188f68145aac58342b624ee264ce98d101fef26`, and reviewed chat event/pagination commit `55877088a5a864558d02724deb4ad027213aff8a`. The official upstream parent is `fec4a5d4f60410f4b753ae7cd4692db1239c1056`.

The accepted source hashes are:

| File                    | SHA-256                                                            |
| ----------------------- | ------------------------------------------------------------------ |
| `runtime.ts`            | `26c591e4092ac956dcd2c35dd9b850c2bab6504540d24d9b50f37448fe95e04b` |
| `chat-auth.ts`          | `ec48a981ddfe4ac21576c48b168497176b7ac80d60d09c684f63ff8a07a5e403` |
| `chat.ts`               | `443040e88e7e996d057229317cdbc81086ad0bc2bd89c933636c9707b14c2477` |
| `chat.security.test.ts` | `9d9cf1684f63fc73212f2ce9a78926659c5ecf3c4d97215d61660ae6655ad43d` |
| `tests/runtime.test.ts` | `00655eaa5bf12c5776b1200e279a27e89fc6e1ba8fae21f6d0d2bb43f6d23a66` |
| Root lockfile           | `7aa1cbe8faaacbdc19b3afa82e894ba6c52d7c0731cc955240a44a2d9fc10db6` |

## Executed checks

Execution used Linux x86-64, Node.js 24.24.0, pnpm 12.16.1, Vitest 5.1.1 and genuine PostgreSQL 17.12. The task-owned database listened only on loopback with SCRAM-SHA-256 host authentication, data checksums, 16 MB shared buffers and a 20-connection limit. Three empty databases separated unread-count, event and runtime fixtures. All data and credentials were synthetic; the services and database shut down cleanly.

| Gate                                                      | Result                                                                                                                                                                                                       |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Filtered frozen dependency installation                   | PASS; all 1,494 lockfile supply-chain entries passed repository policy.                                                                                                                                      |
| Lock graph preservation                                   | PASS; only the private service's Vitest importer changed to the existing official Vitest 5.1.1 snapshot. All official importer/package/snapshot records and the package-manager document remained unchanged. |
| Tooling, pinned Lexicon installation and required codegen | PASS; every `lexicons.json` stayed byte-identical and `--ci` verified pinned content.                                                                                                                        |
| Service/dependency graph and test typecheck               | PASS; `../../node_modules/.bin/tsc --build tsconfig.json` from the service directory.                                                                                                                        |
| Focused lint                                              | PASS, exit 0, no errors; the inherited `express.json` default-import style warning remains.                                                                                                                  |
| Five service test files                                   | PASS; 194/194 tests, 18.23 seconds, 2026-12-12 20:06 UTC.                                                                                                                                                    |
| Declared runtime files                                    | PASS; the private package lists its runtime files and compiled entrypoints exist. It remains intentionally unversioned and is not an npm publication artifact.                                               |

The executed test command, from this directory, was:

```sh
../../node_modules/.bin/vitest run chat.security.test.ts tests/chat-unread-counts.test.ts tests/chat-events.test.ts image-compat.test.ts tests/runtime.test.ts --maxWorkers=2
```

The suite revalidated the previous chat SQL and authentication behavior against the integrated upstream modules. New cases verify read versus write-service scope selection, retained account-only issuer policy, gateway method/user binding, and a mismatched preserved service issuer. Existing image tests exercised the current compiled upstream image implementation. The runtime cases performed the real AppView/bsync migrations and startup, checked HTTP health and anonymous-chat rejection, verified authenticated notification fanout persisted a monotonic read timestamp in PostgreSQL, and proved an invalid internal API key did not write state.

Independent static review of the frozen I1 source found no blocking regression in authentication, resource lifetime, local notification fanout, configuration or CI database isolation. The reviewer reused the recorded test execution and did not duplicate it.

## Remaining release gates

This receipt does not establish a Docker image build, remote CI execution, a deployment, a full PDS/firehose/client user journey, production-scale throughput, a production backup restore, or a physical-device pass. Docker was unavailable in the executor. The runtime test's repository source was an empty local fixture, so it did not validate content ingestion. The existing production/rollback point must remain until the combined release passes its remaining integration and deployment gates.

The earlier 166-test receipt applies only to its earlier base. The 194-test result above is a separate execution against this integrated candidate; it must not be attributed to another source or environment.
