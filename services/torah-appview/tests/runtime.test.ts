import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import { describe, expect, test } from 'vitest'
import * as bsync from '@atproto/bsync'
import { Secp256k1Keypair } from '@atproto/crypto'
import { startTorahAppView } from '../dist/runtime.js'

const A = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const B = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'

const it = test.extend(
  'runtime',
  { scope: 'file' },
  async ({}, { onCleanup }) => {
    const connectionString = process.env.TORAH_APPVIEW_RUNTIME_TEST_DATABASE_URL
    const target = connectionString && new URL(connectionString)
    if (
      !target ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
      !/^\/torah_appview_runtime_test(?:_[a-z0-9]+)?$/.test(target.pathname)
    ) {
      throw new Error(
        'TORAH_APPVIEW_RUNTIME_TEST_DATABASE_URL must name a dedicated empty loopback runtime test database',
      )
    }
    await using stack = new AsyncDisposableStack()
    const pool = new Pool({ connectionString, max: 1 })
    stack.defer(() => pool.end())
    const existing = await pool.query(
      "SELECT nspname FROM pg_namespace WHERE nspname IN ('torah_appview', 'torah_bsync')",
    )
    if (existing.rowCount)
      throw new Error('Refusing to use existing AppView or bsync schemas')
    stack.defer(async () => {
      await pool.query(
        'DROP SCHEMA IF EXISTS torah_appview CASCADE; DROP SCHEMA IF EXISTS torah_bsync CASCADE',
      )
    })

    // @NOTE The declared local source is intentionally empty. This test checks
    // runtime wiring and notification state, not firehose content ingestion.
    const source = stack.use(
      createServer((_req, res) => {
        res.writeHead(404)
        res.end()
      }),
    )
    stack.defer(() => source.closeAllConnections())
    await once(source.listen(0, '127.0.0.1'), 'listening')
    const sourceUrl = `http://127.0.0.1:${(source.address() as AddressInfo).port}`
    const key = await Secp256k1Keypair.create({ exportable: true })
    const runtime = stack.use(
      await startTorahAppView({
        dbUrl: connectionString,
        publicUrl: 'https://appview.fixture.test',
        repoProvider: sourceUrl,
        plcUrl: sourceUrl,
        signingKeyHex: Buffer.from(await key.export()).toString('hex'),
        adminPassword: randomBytes(24).toString('hex'),
        bsyncApiKey: randomBytes(24).toString('hex'),
        appviewPort: 0,
        bsyncPort: 0,
        dataplanePort: 0,
      }),
    )
    const address = runtime.appview.server?.address() as AddressInfo
    const cleanup = stack.move()
    onCleanup(() => cleanup.disposeAsync())
    return { ...runtime, pool, url: `http://127.0.0.1:${address.port}` }
  },
)

describe('integrated independent AppView runtime', () => {
  it('migrates and starts the real local AppView while retaining authenticated chat', async ({
    runtime,
  }) => {
    const response = await fetch(`${runtime.url}/xrpc/_health`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ version: 'torah-social' })
    const anonymous = await fetch(`${runtime.url}/xrpc/chat.bsky.convo.getLog`)
    expect(anonymous.status).toBe(401)
    expect(runtime.bsyncService.ctx.dataplaneClients).toHaveLength(1)
    expect(runtime.appview.ctx.cfg.dataplaneIgnoreBadTls).toBe(false)
    expect(runtime.appview.ctx.cfg.bsyncIgnoreBadTls).toBe(false)
    const tables = await runtime.pool.query(`
      SELECT to_regclass('torah_appview.chat_event') AS event,
             to_regclass('torah_bsync.operation') AS operation
    `)
    expect(tables.rows[0]).toEqual({
      event: 'torah_appview.chat_event',
      operation: 'torah_bsync.operation',
    })
  }, 30_000)

  it('persists notification read state through authenticated bsync and the local dataplane', async ({
    runtime,
  }) => {
    const later = '2026-12-12T10:00:00.000Z'
    const earlier = '2026-12-12T09:00:00.000Z'
    for (const seenAt of [later, earlier]) {
      await runtime.appview.ctx.bsyncClient.fanoutNotificationSeen({
        actorDid: A,
        timestamp: { seconds: BigInt(Date.parse(seenAt) / 1000), nanos: 0 },
      })
    }
    const state = await runtime.pool.query(
      'SELECT "lastSeenNotifs" FROM torah_appview.actor_state WHERE did = $1',
      [A],
    )
    expect(state.rows).toEqual([{ lastSeenNotifs: later }])
  })

  it('keeps bsync read-state writes protected by the configured API key', async ({
    runtime,
  }) => {
    const client = bsync.createClient({
      baseUrl: runtime.appview.ctx.cfg.bsyncUrl,
      httpVersion: '1.1',
      interceptors: [bsync.authWithApiKey('invalid-fixture-key')],
    })
    await expect(
      client.fanoutNotificationSeen({
        actorDid: B,
        timestamp: { seconds: 1n, nanos: 0 },
      }),
    ).rejects.toThrow()
    const state = await runtime.pool.query(
      'SELECT did FROM torah_appview.actor_state WHERE did = $1',
      [B],
    )
    expect(state.rows).toEqual([])
  })
})
