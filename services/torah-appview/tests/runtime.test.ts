import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { Pool } from 'pg'
import { assert, describe, expect, test } from 'vitest'
import { lexicons } from '@atproto/api'
import * as bsync from '@atproto/bsync'
import { TID } from '@atproto/common'
import { Secp256k1Keypair } from '@atproto/crypto'
import { AtUri } from '@atproto/syntax'
import {
  MessageFrame,
  XrpcStreamServer,
  createServiceJwt,
} from '@atproto/xrpc-server'
import { cidForLex } from '../../../packages/lex/lex-cbor/dist/index.js'
import type { LexMap } from '../../../packages/lex/lex-data/dist/index.js'
import { WriteOpAction } from '../../../packages/repo/dist/index.js'
import { createChatPresentationFactory } from '../dist/chat-embeds.js'
import { createChatRouter } from '../dist/chat.js'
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
    const sourceStream = stack.use(
      new XrpcStreamServer({
        server: source,
        path: '/xrpc/com.atproto.sync.subscribeRepos',
        handler: async function* (_req, signal) {
          yield* [] // A valid subscribed stream with no content fixtures.
          if (!signal.aborted) await once(signal, 'abort')
        },
      }),
    )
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
    return {
      ...runtime,
      pool,
      sourceStream,
      url: `http://127.0.0.1:${address.port}`,
    }
  },
)

const sharedPostTest = it.extend(
  'posts',
  { scope: 'file' },
  async ({ runtime }, { onCleanup }) => {
    const actors = new Set<string>()
    let sequence = 0
    let failPreparation = false
    let preparationProbes = 0
    const factory = createChatPresentationFactory(runtime.appview.ctx)
    const app = express()
    app.use(
      createChatRouter(
        runtime.chatDb,
        async (req) => {
          // Isolated presentation fixture only. The separate security suite executes
          // the actual signed verifier; these header actors are all created below.
          const did = req.header('x-fixture-actor')
          if (!did || !actors.has(did))
            throw new Error('Unknown presentation fixture actor')
          return did
        },
        (req, did, signal) => {
          const presentation = factory(req, did, signal)
          return {
            ...presentation,
            async prepare(embeds, signal) {
              // A send must finish its presentation before taking the mutation head.
              // NOWAIT turns an accidental held-head regression into a bounded error.
              const probe = await runtime.chatDb.pool.connect()
              try {
                await probe.query('BEGIN')
                await probe.query(
                  'SELECT rev FROM torah_appview.chat_log_head FOR UPDATE NOWAIT',
                )
                preparationProbes++
              } finally {
                await probe.query('ROLLBACK')
                probe.release()
              }
              await presentation.prepare(embeds, signal)
              if (failPreparation) {
                failPreparation = false
                throw new Error(
                  'Fixture presentation unavailable before mutation',
                )
              }
            },
          }
        },
      ),
    )
    const server = createServer(app)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    onCleanup(async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    })
    const index = async (uri: string, record: Record<string, unknown>) => {
      const cid = await cidForLex(record as LexMap)
      await runtime.repoSub.indexingSvc.indexRecord(
        new AtUri(uri),
        cid,
        record,
        WriteOpAction.Create,
        new Date().toISOString(),
        { disableNotifs: true },
      )
      await runtime.repoSub.background.processAll()
      return cid.toString()
    }
    const actor = async (label: string) => {
      const handle = `shared-post-${++sequence}.example.test`
      const did = `did:web:${handle}`
      actors.add(did)
      await runtime.pool.query(
        'INSERT INTO torah_appview.actor (did, handle, "indexedAt") VALUES ($1, $2, $3)',
        [did, handle, new Date().toISOString()],
      )
      await index(`at://${did}/app.bsky.actor.profile/self`, {
        $type: 'app.bsky.actor.profile',
        displayName: label,
        description: 'isolated presentation fixture',
      })
      await index(`at://${did}/chat.bsky.actor.declaration/self`, {
        $type: 'chat.bsky.actor.declaration',
        allowIncoming: 'all',
      })
      return did
    }
    const request = async (
      did: string,
      method: string,
      nsid: string,
      body?: unknown,
      query: Record<string, string> = {},
    ) => {
      const endpoint = new URL(
        `/xrpc/${nsid.startsWith('chat.bsky.') ? nsid : `chat.bsky.convo.${nsid}`}`,
        url,
      )
      endpoint.search = new URLSearchParams(query).toString()
      const response = await fetch(endpoint, {
        method,
        headers: {
          'x-fixture-actor': did,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      return { status: response.status, body: await response.json() }
    }
    const pair = async () => {
      const sender = await actor('שולח Sender')
      const recipient = await actor('נמען Recipient')
      const result = await request(sender, 'POST', 'getConvoForMembers', {
        members: [recipient],
      })
      expect(result.status).toBe(200)
      return { sender, recipient, convoId: result.body.convo.id as string }
    }
    const post = async () => {
      const author = await actor('מחבר מקור Torah author')
      const uri = `at://${author}/app.bsky.feed.post/${TID.nextStr()}`
      const record = {
        $type: 'app.bsky.feed.post',
        text: 'בראשית — indexed Torah source',
        createdAt: new Date().toISOString(),
        embed: {
          $type: 'app.bsky.embed.external',
          external: {
            uri: 'https://www.sefaria.org/Genesis.1.1',
            title: 'בראשית א׳:א׳',
            description: 'source card metadata already indexed in this network',
          },
        },
      }
      const cid = await index(uri, record)
      return {
        author,
        uri,
        cid,
        record,
        embed: {
          $type: 'app.bsky.embed.record' as const,
          record: { uri, cid },
        },
      }
    }
    return {
      request,
      pair,
      post,
      index,
      actor,
      url,
      failNextPreparation() {
        failPreparation = true
      },
      get preparationProbes() {
        return preparationProbes
      },
      async export(did: string, signal?: AbortSignal) {
        return fetch(`${url}/xrpc/chat.bsky.actor.exportAccountData`, {
          headers: { 'x-fixture-actor': did },
          signal,
        })
      },
    }
  },
)

describe('integrated independent AppView runtime', () => {
  sharedPostTest(
    'reports failed repository ingestion as unhealthy and recovers after an explicit restart',
    async ({ runtime }) => {
      await expect.poll(() => runtime.sourceStream.wss.clients.size).toBe(1)
      const frame = new MessageFrame(
        { name: 'OutdatedCursor' },
        { type: '#info' },
      )
      try {
        for (const client of runtime.sourceStream.wss.clients)
          client.send(frame.toBytes())
        await expect.poll(() => Boolean(runtime.repoSub.failure)).toBe(true)
        const response = await fetch(`${runtime.url}/xrpc/_health`)
        expect(response.status).toBe(503)
        expect(response.headers.get('cache-control')).toBe('no-store')
        expect(await response.json()).toEqual({
          version: 'torah-social',
          error: 'Repository subscription unavailable',
          recoveryRequired: true,
        })
        expect(runtime.repoSub.getCursor()).toBe(0)
      } finally {
        await runtime.repoSub.restart()
      }
      await expect.poll(() => runtime.sourceStream.wss.clients.size).toBe(1)
      expect(runtime.repoSub.failure).toBeUndefined()
      expect((await fetch(`${runtime.url}/xrpc/_health`)).status).toBe(200)
    },
  )

  sharedPostTest(
    'refuses push registration honestly when the real runtime has no Courier',
    async ({ runtime }) => {
      const did = 'did:plc:pppppppppppppppppppppppp'
      const key = await Secp256k1Keypair.create()
      const cache = runtime.dataplane.idResolver.did.cache
      assert(cache)
      await using cleanup = new AsyncDisposableStack()
      cleanup.defer(() => cache.clearEntry(did))
      // @NOTE Only this identity document is a fixture. The request traverses
      // real HTTP, the scoped verifier and the runtime's actual local dataplane.
      await cache.cacheDid(did, {
        id: did,
        verificationMethod: [
          {
            id: `${did}#atproto`,
            type: 'Multikey',
            controller: did,
            publicKeyMultibase: key.did().slice('did:key:'.length),
          },
        ],
      })
      expect(runtime.appview.ctx.courierClient).toBeUndefined()
      expect(runtime.appview.ctx.cfg.courierUrl).toBeUndefined()
      expect(runtime.appview.ctx.cfg.courierIgnoreBadTls).toBe(false)
      for (const name of ['registerPush', 'unregisterPush']) {
        const method = `app.bsky.notification.${name}`
        const token = await createServiceJwt({
          iss: did,
          aud: runtime.appview.ctx.cfg.serverDid,
          lxm: method,
          keypair: key,
        })
        const response = await fetch(`${runtime.url}/xrpc/${method}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            serviceDid: runtime.appview.ctx.cfg.serverDid,
            platform: 'ios',
            appId: 'test.torah.synthetic',
            token: 'synthetic-local-token-not-a-device-token',
          }),
        })
        expect(response.status).toBe(501)
        expect((await response.json()).error).toBe('MethodNotImplemented')
      }
    },
    30_000,
  )

  sharedPostTest(
    'migrates and starts the real local AppView while retaining authenticated chat',
    async ({ runtime }) => {
      const response = await fetch(`${runtime.url}/xrpc/_health`)
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ version: 'torah-social' })
      const anonymous = await fetch(
        `${runtime.url}/xrpc/chat.bsky.convo.getLog`,
      )
      expect(anonymous.status).toBe(401)
      const anonymousReport = await fetch(
        `${runtime.url}/xrpc/com.atproto.moderation.createReport`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            reasonType: 'com.atproto.moderation.defs#reasonOther',
            subject: { $type: 'com.atproto.admin.defs#repoRef', did: A },
          }),
        },
      )
      expect(anonymousReport.status).toBe(401)
      const anonymousInbox = await fetch(
        `${runtime.url}/xrpc/tools.ozone.inbox.listReports`,
      )
      expect(anonymousInbox.status).toBe(401)
      expect(runtime.bsyncService.ctx.dataplaneClients).toHaveLength(1)
      expect(runtime.appview.ctx.cfg.dataplaneIgnoreBadTls).toBe(false)
      expect(runtime.appview.ctx.cfg.bsyncIgnoreBadTls).toBe(false)
      const tables = await runtime.pool.query(`
      SELECT to_regclass('torah_appview.chat_event') AS event,
             to_regclass('torah_bsync.operation') AS operation,
             to_regclass('torah_appview.torah_report') AS report,
             to_regclass('torah_appview.torah_inbox_seen') AS inbox
    `)
      expect(tables.rows[0]).toEqual({
        event: 'torah_appview.chat_event',
        operation: 'torah_bsync.operation',
        report: 'torah_appview.torah_report',
        inbox: 'torah_appview.torah_inbox_seen',
      })
    },
    30_000,
  )

  sharedPostTest(
    'serves actual own report receipts and seen state through the mounted runtime router',
    async ({ runtime, posts }) => {
      const did = await posts.actor('reporter fixture')
      const target = await posts.actor('reported fixture')
      const key = await Secp256k1Keypair.create()
      const cache = runtime.dataplane.idResolver.did.cache
      assert(cache)
      await using cleanup = new AsyncDisposableStack()
      cleanup.defer(() => cache.clearEntry(did))
      await cache.cacheDid(did, {
        id: did,
        verificationMethod: [
          {
            id: `${did}#atproto`,
            type: 'Multikey',
            controller: did,
            publicKeyMultibase: key.did().slice('did:key:'.length),
          },
        ],
      })
      const call = async (method: string, body?: unknown, query?: string) => {
        const token = await createServiceJwt({
          iss: did,
          aud: runtime.appview.ctx.cfg.serverDid,
          lxm: method,
          keypair: key,
        })
        const response = await fetch(
          `${runtime.url}/xrpc/${method}${query ?? ''}`,
          {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              ...(body === undefined
                ? {}
                : { 'content-type': 'application/json' }),
            },
            body: body === undefined ? undefined : JSON.stringify(body),
          },
        )
        const data = await response.json()
        if (response.status === 200)
          lexicons.assertValidXrpcOutput(method, data)
        return {
          status: response.status,
          data,
          cache: response.headers.get('cache-control'),
        }
      }
      const sent = await call('com.atproto.moderation.createReport', {
        reasonType: 'com.atproto.moderation.defs#reasonOther',
        subject: { $type: 'com.atproto.admin.defs#repoRef', did: target },
      })
      expect(sent.status).toBe(200)
      const listed = await call('tools.ozone.inbox.listReports')
      expect(listed.status).toBe(200)
      expect(listed.cache).toBe('no-store')
      expect(listed.data.reports).toHaveLength(1)
      expect(listed.data.reports[0]).toMatchObject({
        id: sent.data.id,
        src: runtime.appview.ctx.cfg.modServiceDid,
        status: 'pending',
        isRead: false,
      })
      const detail = await call(
        'tools.ozone.inbox.getReport',
        undefined,
        `?id=${sent.data.id}`,
      )
      expect(detail.data.report.subject).toEqual(sent.data.subject)
      const marked = await call('tools.ozone.inbox.updateSeen', {
        sections: ['reports'],
      })
      expect(marked.status).toBe(200)
      expect(
        (
          await call(
            'tools.ozone.inbox.listReports',
            undefined,
            '?filter=unread',
          )
        ).data.reports,
      ).toEqual([])
      const unavailable = await call('tools.ozone.inbox.getUnreadCount')
      expect(unavailable.status).toBe(501)
      expect(unavailable.data.error).toBe('MethodNotImplemented')
    },
  )

  sharedPostTest(
    'persists notification read state through authenticated bsync and the local dataplane',
    async ({ runtime }) => {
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
    },
  )

  sharedPostTest(
    'keeps bsync read-state writes protected by the configured API key',
    async ({ runtime }) => {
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
    },
  )
})

describe('actual local AppView shared-post presentation', () => {
  sharedPostTest(
    'accepts an embed-only message and returns real indexed views on send, peer history, replay and conversation lists',
    async ({ runtime, posts }) => {
      const pair = await posts.pair()
      const post = await posts.post()
      const initial = await posts.request(pair.recipient, 'GET', 'getLog')
      const beforeProbes = posts.preparationProbes
      const sent = await posts.request(pair.sender, 'POST', 'sendMessage', {
        convoId: pair.convoId,
        message: { text: '', embed: post.embed },
      })
      expect(sent.status).toBe(200)
      expect(posts.preparationProbes).toBeGreaterThan(beforeProbes)
      lexicons.assertValidXrpcOutput('chat.bsky.convo.sendMessage', sent.body)
      expect(sent.body).toMatchObject({
        text: '',
        embed: {
          $type: 'app.bsky.embed.record#view',
          record: {
            $type: 'app.bsky.embed.record#viewRecord',
            uri: post.uri,
            cid: post.cid,
            author: { did: post.author, displayName: 'מחבר מקור Torah author' },
            value: { text: post.record.text },
          },
        },
      })
      expect(sent.body.embed.record.embeds[0]).toMatchObject({
        $type: 'app.bsky.embed.external#view',
        external: { uri: 'https://www.sefaria.org/Genesis.1.1' },
      })
      const stored = (
        await runtime.chatDb.pool.query(
          'SELECT text, embed FROM torah_appview.chat_message WHERE id = $1',
          [sent.body.id],
        )
      ).rows[0]
      expect(stored).toEqual({ text: '', embed: post.embed })
      const history = await posts.request(
        pair.recipient,
        'GET',
        'getMessages',
        undefined,
        { convoId: pair.convoId },
      )
      lexicons.assertValidXrpcOutput(
        'chat.bsky.convo.getMessages',
        history.body,
      )
      expect(history.body.messages[0].embed.record.uri).toBe(post.uri)
      const replay = await posts.request(
        pair.recipient,
        'GET',
        'getLog',
        undefined,
        { cursor: initial.body.cursor },
      )
      lexicons.assertValidXrpcOutput('chat.bsky.convo.getLog', replay.body)
      expect(replay.body.logs[0].message.embed.record.cid).toBe(post.cid)
      for (const method of [
        'getConvo',
        'getConvoAvailability',
        'listConvos',
        'listConvoRequests',
      ]) {
        const query: Record<string, string> =
          method === 'getConvo'
            ? { convoId: pair.convoId }
            : method === 'getConvoAvailability'
              ? { members: pair.sender }
              : {}
        const result = await posts.request(
          pair.recipient,
          'GET',
          method,
          undefined,
          query,
        )
        expect(result.status).toBe(200)
        const convo =
          result.body.convo ??
          result.body.convos?.[0] ??
          result.body.requests?.[0]
        expect(convo.lastMessage.embed.record.uri).toBe(post.uri)
      }
    },
    20_000,
  )

  sharedPostTest(
    'preserves embedded posts inside one-level replies, private tombstones, reaction returns and JSONL export',
    async ({ posts }) => {
      const pair = await posts.pair()
      const post = await posts.post()
      const first = await posts.request(pair.sender, 'POST', 'sendMessage', {
        convoId: pair.convoId,
        message: { text: '', embed: post.embed },
      })
      const reply = await posts.request(pair.recipient, 'POST', 'sendMessage', {
        convoId: pair.convoId,
        message: { text: 'תגובה למקור', replyTo: { messageId: first.body.id } },
      })
      expect(reply.status).toBe(200)
      expect(reply.body.replyTo.embed.record.uri).toBe(post.uri)
      const reaction = await posts.request(pair.sender, 'POST', 'addReaction', {
        convoId: pair.convoId,
        messageId: reply.body.id,
        value: '👍',
      })
      expect(reaction.body.message.replyTo.embed.record.cid).toBe(post.cid)
      const exported = await posts.export(pair.recipient)
      const lines = (await exported.text())
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line))
      const exportedReply = lines.find(
        (line) => line.type === 'message' && line.message.id === reply.body.id,
      ).message
      expect(exportedReply.replyTo.embed.record.uri).toBe(post.uri)
      expect(lines.at(-1).type).toBe('complete')
      expect(
        (
          await posts.request(pair.recipient, 'POST', 'deleteMessageForSelf', {
            convoId: pair.convoId,
            messageId: first.body.id,
          })
        ).status,
      ).toBe(200)
      const own = await posts.request(
        pair.recipient,
        'GET',
        'getMessages',
        undefined,
        { convoId: pair.convoId },
      )
      expect(own.body.messages[0].replyTo.$type).toBe(
        'chat.bsky.convo.defs#deletedMessageView',
      )
      expect(JSON.stringify(own.body)).not.toContain(post.uri)
      const peer = await posts.request(
        pair.sender,
        'GET',
        'getMessages',
        undefined,
        { convoId: pair.convoId },
      )
      expect(peer.body.messages[0].replyTo.embed.record.uri).toBe(post.uri)
      lexicons.assertValidXrpcOutput('chat.bsky.convo.getMessages', own.body)
    },
    20_000,
  )

  sharedPostTest(
    'uses current viewer blocks and takedowns instead of a sender-supplied cached view',
    async ({ runtime, posts }) => {
      const pair = await posts.pair()
      const post = await posts.post()
      const sent = await posts.request(pair.sender, 'POST', 'sendMessage', {
        convoId: pair.convoId,
        message: { text: 'shared post', embed: post.embed },
      })
      expect(sent.status).toBe(200)
      const blockUri = `at://${pair.recipient}/app.bsky.graph.block/${TID.nextStr()}`
      await posts.index(blockUri, {
        $type: 'app.bsky.graph.block',
        subject: post.author,
        createdAt: new Date().toISOString(),
      })
      const blocked = await posts.request(
        pair.recipient,
        'GET',
        'getMessages',
        undefined,
        { convoId: pair.convoId },
      )
      expect(blocked.body.messages[0].embed.record).toMatchObject({
        $type: 'app.bsky.embed.record#viewBlocked',
        blocked: true,
        author: { did: post.author },
      })
      expect(JSON.stringify(blocked.body)).not.toContain(post.record.text)
      const peer = await posts.request(
        pair.sender,
        'GET',
        'getMessages',
        undefined,
        { convoId: pair.convoId },
      )
      expect(peer.body.messages[0].embed.record.value.text).toBe(
        post.record.text,
      )
      const cached = structuredClone(sent.body.embed)
      cached.record.value.text = 'must never trust a stored view body'
      await runtime.chatDb.pool.query(
        'UPDATE torah_appview.chat_message SET embed = $1 WHERE id = $2',
        [cached, sent.body.id],
      )
      const reloaded = await posts.request(
        pair.recipient,
        'GET',
        'getMessages',
        undefined,
        { convoId: pair.convoId },
      )
      expect(reloaded.body.messages[0].embed.record.$type).toBe(
        'app.bsky.embed.record#viewBlocked',
      )
      expect(JSON.stringify(reloaded.body)).not.toContain('must never trust')
      await runtime.pool.query(
        'UPDATE torah_appview.record SET "takedownRef" = $1 WHERE uri = $2',
        ['fixture-takedown', post.uri],
      )
      const removed = await posts.request(
        pair.sender,
        'GET',
        'getMessages',
        undefined,
        { convoId: pair.convoId },
      )
      expect(removed.body.messages[0].embed.record).toMatchObject({
        $type: 'app.bsky.embed.record#viewNotFound',
        notFound: true,
      })
      lexicons.assertValidXrpcOutput(
        'chat.bsky.convo.getMessages',
        removed.body,
      )
    },
    20_000,
  )

  sharedPostTest(
    'returns a genuine local not-found view and rejects unsupported or invalid embeds before mutation',
    async ({ runtime, posts }) => {
      const pair = await posts.pair()
      const post = await posts.post()
      const missing = {
        ...post.embed,
        record: {
          ...post.embed.record,
          uri: `at://${post.author}/app.bsky.feed.post/${TID.nextStr()}`,
        },
      }
      const sent = await posts.request(pair.sender, 'POST', 'sendMessage', {
        convoId: pair.convoId,
        message: { text: '', embed: missing },
      })
      expect(sent.status).toBe(200)
      expect(sent.body.embed.record).toEqual({
        $type: 'app.bsky.embed.record#viewNotFound',
        uri: missing.record.uri,
        notFound: true,
      })
      const head = (
        await runtime.chatDb.pool.query(
          'SELECT rev FROM torah_appview.chat_log_head',
        )
      ).rows
      for (const embed of [
        { $type: 'chat.bsky.embed.joinLink', code: 'disabled-group-feature' },
        { ...post.embed, record: { ...post.embed.record, cid: 'invalid-cid' } },
        {
          ...post.embed,
          record: {
            ...post.embed.record,
            uri: `at://${post.author}/app.bsky.feed.generator/fixture`,
          },
        },
      ])
        expect(
          (
            await posts.request(pair.sender, 'POST', 'sendMessage', {
              convoId: pair.convoId,
              message: { text: '', embed },
            })
          ).status,
        ).toBe(400)
      expect(
        (
          await runtime.chatDb.pool.query(
            'SELECT rev FROM torah_appview.chat_log_head',
          )
        ).rows,
      ).toEqual(head)
      expect(
        (
          await posts.request(pair.sender, 'POST', 'sendMessage', {
            convoId: pair.convoId,
            message: { text: '' },
          })
        ).status,
      ).toBe(400)
    },
    20_000,
  )

  sharedPostTest(
    'does not commit a message or acceptance when preparation fails, and succeeds once on retry',
    async ({ runtime, posts }) => {
      const pair = await posts.pair()
      const post = await posts.post()
      const head = (
        await runtime.chatDb.pool.query(
          'SELECT rev FROM torah_appview.chat_log_head',
        )
      ).rows
      posts.failNextPreparation()
      const input = {
        convoId: pair.convoId,
        message: { text: '', embed: post.embed },
      }
      expect(
        (await posts.request(pair.sender, 'POST', 'sendMessage', input)).status,
      ).toBe(500)
      expect(
        (
          await runtime.chatDb.pool.query(
            'SELECT id FROM torah_appview.chat_message WHERE convo_id = $1',
            [pair.convoId],
          )
        ).rows,
      ).toEqual([])
      expect(
        (
          await runtime.chatDb.pool.query(
            'SELECT status FROM torah_appview.chat_member WHERE convo_id = $1',
            [pair.convoId],
          )
        ).rows.every((row) => row.status === 'request'),
      ).toBe(true)
      expect(
        (
          await runtime.chatDb.pool.query(
            'SELECT rev FROM torah_appview.chat_log_head',
          )
        ).rows,
      ).toEqual(head)
      // A retry is a new presentation request: a post removed after the failed
      // preparation must not reuse the previously hydrated body.
      await runtime.repoSub.indexingSvc.deleteRecord(new AtUri(post.uri))
      await runtime.repoSub.background.processAll()
      const retry = await posts.request(
        pair.sender,
        'POST',
        'sendMessage',
        input,
      )
      expect(retry.status).toBe(200)
      expect(retry.body.embed.record).toEqual({
        $type: 'app.bsky.embed.record#viewNotFound',
        uri: post.uri,
        notFound: true,
      })
      expect(JSON.stringify(retry.body)).not.toContain(post.record.text)
      expect(
        (
          await runtime.chatDb.pool.query(
            'SELECT id FROM torah_appview.chat_message WHERE convo_id = $1',
            [pair.convoId],
          )
        ).rows,
      ).toEqual([{ id: retry.body.id }])
    },
    20_000,
  )

  sharedPostTest(
    'renders a bounded embed-only batch and its history pages with the original strong references',
    async ({ runtime, posts }) => {
      const pair = await posts.pair()
      const post = await posts.post()
      const items = Array.from({ length: 100 }, () => ({
        convoId: pair.convoId,
        message: { text: '', embed: post.embed },
      }))
      const result = await posts.request(
        pair.sender,
        'POST',
        'sendMessageBatch',
        { items },
      )
      expect(result.status).toBe(200)
      expect(result.body.items).toHaveLength(100)
      expect(
        result.body.items.every(
          (message: { embed: { record: { uri: string } } }) =>
            message.embed.record.uri === post.uri,
        ),
      ).toBe(true)
      lexicons.assertValidXrpcOutput(
        'chat.bsky.convo.sendMessageBatch',
        result.body,
      )
      const first = await posts.request(
        pair.recipient,
        'GET',
        'getMessages',
        undefined,
        { convoId: pair.convoId, limit: '50' },
      )
      const second = await posts.request(
        pair.recipient,
        'GET',
        'getMessages',
        undefined,
        { convoId: pair.convoId, limit: '50', cursor: first.body.cursor },
      )
      expect(first.body.messages).toHaveLength(50)
      expect(second.body.messages).toHaveLength(50)
      expect(
        new Set(
          [...first.body.messages, ...second.body.messages].map(
            (message: { id: string }) => message.id,
          ),
        ).size,
      ).toBe(100)
      expect(second.body.cursor).toBeUndefined()
      const stored = await runtime.chatDb.pool.query(
        'SELECT DISTINCT embed FROM torah_appview.chat_message WHERE convo_id = $1',
        [pair.convoId],
      )
      expect(stored.rows).toEqual([{ embed: post.embed }])
    },
    20_000,
  )

  sharedPostTest(
    'finishes real hydrated export while every other chat-pool connection is held and releases all resources',
    async ({ runtime, posts }) => {
      const pair = await posts.pair()
      const post = await posts.post()
      const sent = await posts.request(pair.sender, 'POST', 'sendMessage', {
        convoId: pair.convoId,
        message: { text: '', embed: post.embed },
      })
      expect(sent.status).toBe(200)
      expect(runtime.chatDb.pool).not.toBe(runtime.db.pool)
      expect(runtime.chatDb.pool.options.max).toBe(4)
      expect(runtime.db.pool.options.max).toBe(10)
      const held = []
      try {
        for (let i = 0; i < 3; i++)
          held.push(await runtime.chatDb.pool.connect())
        const response = await posts.export(
          pair.recipient,
          AbortSignal.timeout(5_000),
        )
        expect(response.status).toBe(200)
        const records = (await response.text())
          .trimEnd()
          .split('\n')
          .map((line) => JSON.parse(line))
        expect(
          records.find((record) => record.type === 'message').message.embed
            .record.uri,
        ).toBe(post.uri)
        expect(records.at(-1).type).toBe('complete')
        expect(runtime.chatDb.pool.waitingCount).toBe(0)
      } finally {
        for (const client of held) client.release()
      }
      const active = await runtime.pool.query(
        "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'",
      )
      expect(active.rows[0].count).toBe(0)
    },
    20_000,
  )

  sharedPostTest(
    'cancels queued hydration, releases the checked-out export client, and drains its owned work after pool contention ends',
    async ({ runtime, posts }) => {
      const pair = await posts.pair()
      const post = await posts.post()
      expect(
        (
          await posts.request(pair.sender, 'POST', 'sendMessage', {
            convoId: pair.convoId,
            message: { text: '', embed: post.embed },
          })
        ).status,
      ).toBe(200)
      const held = []
      const controller = new AbortController()
      const waitFor = async (condition: () => boolean, label: string) => {
        const deadline = Date.now() + 3_000
        while (!condition() && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 20))
        expect(condition(), label).toBe(true)
      }
      try {
        // The durable subscription owns one nontransactional lease in this pool.
        await waitFor(
          () => runtime.db.pool.idleCount + 1 === runtime.db.pool.totalCount,
          'only the subscription lease should remain checked out before saturation',
        )
        for (let i = 0; i < runtime.db.pool.options.max! - 1; i++)
          held.push(await runtime.db.pool.connect())
        const response = await posts.export(pair.recipient, controller.signal)
        expect(response.status).toBe(200)
        const consumed = response.text().then(
          () => ({ aborted: false }),
          () => ({ aborted: true }),
        )
        await waitFor(
          () => runtime.db.pool.waitingCount > 0,
          'the real dataplane query must be queued behind the held pool',
        )
        expect(runtime.chatDb.pool.idleCount).toBeLessThan(
          runtime.chatDb.pool.totalCount,
        )
        controller.abort()
        expect((await consumed).aborted).toBe(true)
        await waitFor(
          () =>
            runtime.chatDb.pool.idleCount === runtime.chatDb.pool.totalCount,
          'aborted hydration must release its checked-out chat export client before dataplane slots open',
        )
        const activity = await runtime.pool.query(
          "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'",
        )
        expect(activity.rows[0].count).toBe(0)
      } finally {
        controller.abort()
        for (const client of held) client.release()
      }
      // Upstream SQL acquisitions already queued by the RPC server may drain
      // only once their pool slots become available; all must settle afterwards.
      await waitFor(
        () =>
          runtime.db.pool.waitingCount === 0 &&
          runtime.db.pool.idleCount + 1 === runtime.db.pool.totalCount,
        'cancelled dataplane work must drain after the owned held clients release',
      )
      expect(runtime.chatDb.pool.waitingCount).toBe(0)
      const history = await posts.request(
        pair.recipient,
        'GET',
        'getMessages',
        undefined,
        {
          convoId: pair.convoId,
        },
      )
      expect(history.status).toBe(200)
      expect(history.body.messages[0].embed.record.uri).toBe(post.uri)
    },
    20_000,
  )
})
