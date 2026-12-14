import { readCourierOptions } from './push.ts'
import { startTorahAppView } from './runtime.ts'

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required environment variable ${name}`)
  return value
}

async function main() {
  const publicUrl = requiredEnv('TORAH_APPVIEW_PUBLIC_URL')
  const repoProvider = requiredEnv('TORAH_APPVIEW_REPO_PROVIDER')
  const runtime = await startTorahAppView({
    dbUrl: requiredEnv('TORAH_APPVIEW_DB_URL'),
    publicUrl,
    repoProvider,
    signingKeyHex: requiredEnv('TORAH_APPVIEW_SIGNING_KEY'),
    adminPassword: requiredEnv('TORAH_APPVIEW_ADMIN_PASSWORD'),
    bsyncApiKey: requiredEnv('TORAH_APPVIEW_BSYNC_API_KEY'),
    plcUrl: process.env.TORAH_APPVIEW_PLC_URL || 'https://plc.directory',
    chatDid: process.env.TORAH_APPVIEW_CHAT_DID,
    courier: readCourierOptions(),
  })
  console.log(`Torah Social AppView running at ${publicUrl}`)
  console.log(`AppView DID: ${runtime.appview.ctx.cfg.serverDid}`)
  console.log(`Indexing only: ${repoProvider}`)

  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    try {
      await runtime[Symbol.asyncDispose]()
    } catch (error) {
      console.error(error)
      process.exitCode = 1
    }
  }
  process.once('SIGTERM', () => void shutdown())
  process.once('SIGINT', () => void shutdown())
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
