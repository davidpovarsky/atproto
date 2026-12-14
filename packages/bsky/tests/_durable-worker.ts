// A separate owned process for the crash/replay acceptance case.
import { Database, RepoSubscription } from '@atproto/bsky'
import {
  type DidDocument,
  DidResolver,
  HandleResolver,
  IdResolver,
} from '@atproto/identity'

const dbUrl = process.env.FIXTURE_DB_URL
const source = process.env.FIXTURE_SOURCE
const rawDocument = process.env.FIXTURE_DOCUMENT
const handle = process.env.FIXTURE_HANDLE
if (!dbUrl || !source || !rawDocument || !handle)
  throw new Error('Missing owned fixture configuration')
const target = new URL(dbUrl)
if (
  target.hostname !== '127.0.0.1' ||
  !target.pathname.startsWith('/torah_durable_') ||
  new URL(source).hostname !== '127.0.0.1' ||
  new URL(source).protocol !== 'ws:'
) {
  throw new Error('Crash fixture requires its own loopback database')
}
const document: DidDocument = JSON.parse(rawDocument)
class OwnedDidResolver extends DidResolver {
  override async resolveNoCheck(did: string) {
    return did === document.id ? document : null
  }
}
class OwnedHandleResolver extends HandleResolver {
  override async resolve(name: string) {
    return name === handle ? document.id : undefined
  }
}
const idResolver = new IdResolver()
idResolver.did = new OwnedDidResolver({})
idResolver.handle = new OwnedHandleResolver()
const db = new Database({ url: dbUrl, poolSize: 3 })
const sub = new RepoSubscription({
  db,
  service: source,
  idResolver,
  durableCursor: true,
})
let stopping = false
const shutdown = async () => {
  if (stopping) return
  stopping = true
  try {
    await sub.destroy()
    await db.close()
  } finally {
    process.disconnect?.()
  }
}
process.once(
  'SIGTERM',
  () =>
    void shutdown().catch(() => {
      process.exitCode = 1
    }),
)
process.once(
  'SIGINT',
  () =>
    void shutdown().catch(() => {
      process.exitCode = 1
    }),
)
await sub.start()
process.send?.({ ready: true })

process.once(
  'disconnect',
  () =>
    void shutdown().catch(() => {
      process.exitCode = 1
    }),
)
