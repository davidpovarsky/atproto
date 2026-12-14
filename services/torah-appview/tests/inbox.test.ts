import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { Pool } from 'pg'
import { describe, expect, test } from 'vitest'
import { lexicons } from '@atproto/api'
import { TID } from '@atproto/common'
import { type Keypair, P256Keypair, Secp256k1Keypair } from '@atproto/crypto'
import { AuthRequiredError, createServiceJwt } from '@atproto/xrpc-server'
import { AuthVerifier } from '../../../packages/bsky/dist/auth/verifier.js'
import { cidForLex } from '../../../packages/lex/lex-cbor/dist/index.js'
import { createChatAuthenticator } from '../chat-auth.ts'
import { initChatTables } from '../chat.ts'
import { createInboxRouter, initInboxTables } from '../inbox.ts'
import { createReportsRouter, initReportTables } from '../reports.ts'

const A = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const B = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
const C = 'did:plc:cccccccccccccccccccccccc'
const D = 'did:plc:dddddddddddddddddddddddd'
const LIST = 'tools.ozone.inbox.listReports'
const DETAIL = 'tools.ozone.inbox.getReport'
const SEEN = 'tools.ozone.inbox.updateSeen'
const REPORT = 'com.atproto.moderation.createReport'
const UNREAD = 'tools.ozone.inbox.getUnreadCount'
const reasonType = 'com.atproto.moderation.defs#reasonOther'
const URI = `at://${B}/app.bsky.feed.post/inbox-fixture`

const it = test.extend('inbox', async ({}, { onCleanup }) => {
  await using stack = new AsyncDisposableStack()
  const connectionString = process.env.TORAH_INBOX_TEST_DATABASE_URL ?? ''
  const target = connectionString && new URL(connectionString)
  if (
    !target ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
    !/^\/torah_inbox_test(?:_[a-z0-9]+)?$/.test(target.pathname)
  )
    throw new Error(
      'TORAH_INBOX_TEST_DATABASE_URL must name a dedicated empty loopback inbox test database',
    )
  let pool = new Pool({
    connectionString,
    max: 4,
    application_name: 'torah-inbox-tests',
  })
  stack.defer(() => pool.end())
  const database = { pool }
  const existing = await pool.query(
    "SELECT to_regnamespace('torah_appview') AS existing",
  )
  if (existing.rows[0].existing !== null)
    throw new Error('Refusing an existing Torah schema for inbox tests')
  await pool.query('CREATE SCHEMA torah_appview')
  stack.defer(() =>
    pool.query('DROP SCHEMA torah_appview CASCADE').then(() => {}),
  )
  stack.defer(async () => {
    const active = await pool.query(
      "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND state='idle in transaction'",
    )
    expect(active.rows[0].count).toBe(0)
  })
  const keys = new Map<string, Keypair>()
  for (const did of [A, B, C, D]) keys.set(did, await P256Keypair.create())
  const serviceDid = (
    await Secp256k1Keypair.create()
  ).did() as `did:key:${string}`
  const cid = (
    await cidForLex({ text: 'synthetic local inbox subject' })
  ).toString()
  const dataplane = {
    async getIdentityByDid({ did }: { did: string }) {
      const key = keys.get(did)
      if (!key) throw new AuthRequiredError('Unknown fixture identity')
      const method = {
        Type: 'Multikey',
        PublicKeyMultibase: key.did().slice('did:key:'.length),
      }
      return {
        keys: Buffer.from(
          JSON.stringify({ atproto: method, atproto_label: method }),
        ),
      }
    },
  } as unknown as ConstructorParameters<typeof AuthVerifier>[0]
  const verifier = new AuthVerifier(dataplane, {
    ownDid: serviceDid,
    alternateAudienceDids: ['did:web:inbox.fixture.test'],
    modServiceDid: serviceDid,
    adminPasses: [],
  })
  const authenticate = createChatAuthenticator(verifier)
  const app = express()
  app.use(createReportsRouter(database, authenticate))
  app.use(createInboxRouter(database, authenticate, serviceDid))
  const server = stack.use(createServer(app))
  stack.defer(() => server.closeAllConnections())
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  await pool.query(`CREATE TABLE torah_appview.actor (did TEXT PRIMARY KEY, handle TEXT, "takedownRef" TEXT, "upstreamStatus" TEXT);
    CREATE TABLE torah_appview.record (uri TEXT PRIMARY KEY, cid TEXT NOT NULL, did TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE torah_appview.moderation_report (id INTEGER PRIMARY KEY, sentinel TEXT NOT NULL);
    INSERT INTO torah_appview.moderation_report VALUES (1, 'legacy evidence retained')`)
  await initChatTables(pool)
  await initReportTables(pool)
  await initInboxTables(pool)
  for (const did of [A, B, C])
    await pool.query('INSERT INTO torah_appview.actor (did) VALUES ($1)', [did])
  await pool.query(
    'INSERT INTO torah_appview.record (uri,cid,did,json) VALUES ($1,$2,$3,$4)',
    [URI, cid, B, JSON.stringify({ text: 'Never copy this record body' })],
  )
  await pool.query(
    'INSERT INTO torah_appview.chat_convo (id,rev) VALUES ($1,$2)',
    ['inbox-ab', TID.nextStr()],
  )
  for (const did of [A, B])
    await pool.query(
      "INSERT INTO torah_appview.chat_member (convo_id,did,status) VALUES ('inbox-ab',$1,'accepted')",
      [did],
    )
  await pool.query(
    'INSERT INTO torah_appview.chat_message (id,convo_id,sender_did,rev,text) VALUES ($1,$2,$3,$4,$5)',
    [
      'inbox-message',
      'inbox-ab',
      B,
      TID.nextStr(),
      'Never copy this private message body',
    ],
  )
  async function token(
    method: string,
    options: {
      actor?: string
      aud?: string
      iss?: string
      lxm?: string | null
      expired?: boolean
      wrongKey?: boolean
    } = {},
  ) {
    const actor = options.actor ?? A
    return createServiceJwt({
      iss: options.iss ?? actor,
      aud: options.aud ?? serviceDid,
      lxm: options.lxm === undefined ? method : options.lxm,
      exp: options.expired ? Math.floor(Date.now() / 1000) - 60 : undefined,
      keypair: options.wrongKey ? await P256Keypair.create() : keys.get(actor)!,
    })
  }

  async function request(
    method: string,
    options: {
      actor?: string
      bearer?: string | null
      params?: Record<string, string | number>
      body?: unknown
      httpMethod?: string
    } = {},
  ) {
    const target = new URL('/xrpc/' + method, url)
    for (const [key, value] of Object.entries(options.params ?? {}))
      target.searchParams.set(key, String(value))
    const bearer =
      options.bearer === undefined
        ? await token(method, { actor: options.actor })
        : options.bearer
    const response = await fetch(target, {
      method:
        options.httpMethod ?? (options.body === undefined ? 'GET' : 'POST'),
      headers: {
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        ...(options.body === undefined
          ? {}
          : { 'content-type': 'application/json' }),
      },
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
    })
    const text = await response.text()
    const body = text ? JSON.parse(text) : undefined
    if (response.status === 200 && body)
      lexicons.assertValidXrpcOutput(method, body)
    return { status: response.status, headers: response.headers, body }
  }

  const account = () => ({ $type: 'com.atproto.admin.defs#repoRef', did: B })
  const record = () => ({ $type: 'com.atproto.repo.strongRef', uri: URI, cid })
  const message = () => ({
    $type: 'chat.bsky.convo.defs#messageRef',
    did: B,
    convoId: 'inbox-ab',
    messageId: 'inbox-message',
  })
  const convo = () => ({
    $type: 'chat.bsky.convo.defs#convoRef',
    did: B,
    convoId: 'inbox-ab',
  })

  async function submit(
    subject: unknown = account(),
    actor = A,
    reason?: string,
  ) {
    const result = await request(REPORT, {
      actor,
      body: {
        reasonType,
        subject,
        ...(reason === undefined ? {} : { reason }),
      },
    })
    expect(result.status).toBe(200)
    return result.body
  }

  async function fixtureReceipt(at: string, actor = A) {
    const result = await pool.query(
      `INSERT INTO torah_appview.torah_report (reported_by, reason_type, subject, created_at)
       VALUES ($1,$2,$3::jsonb,$4::timestamptz) RETURNING id::text`,
      [actor, reasonType, JSON.stringify(account()), at],
    )
    return Number(result.rows[0].id)
  }

  async function reconnect() {
    await pool.end()
    pool = new Pool({
      connectionString,
      max: 4,
      application_name: 'torah-inbox-reconnected-tests',
    })
    database.pool = pool
  }
  const cleanup = stack.move()
  onCleanup(() => cleanup.disposeAsync())
  return {
    get pool() {
      return pool
    },
    serviceDid,
    cid,
    token,
    request,
    submit,
    fixtureReceipt,
    reconnect,
    subjects: { account, record, message, conversation: convo },
  }
})

describe('authenticated reporter receipt inbox', () => {
  it.for([LIST, DETAIL, UNREAD, SEEN])(
    'requires actual account authentication for %s',
    async (method, { inbox }) => {
      const result = await inbox.request(method, {
        bearer: null,
        ...(method === DETAIL ? { params: { id: 1 } } : {}),
        ...(method === SEEN ? { body: { sections: ['reports'] } } : {}),
      })
      expect(result.status).toBe(401)
      expect(result.headers.get('cache-control')).toBe('no-store')
    },
  )

  it.for([
    'wrongKey',
    'expired',
    'wrongAudience',
    'wrongMethod',
    'labeler',
    'missingMethod',
  ])(
    'rejects %s credentials without returning private rows',
    async (kind, { inbox }) => {
      await inbox.submit()
      const options =
        kind === 'wrongKey'
          ? { wrongKey: true }
          : kind === 'expired'
            ? { expired: true }
            : kind === 'wrongAudience'
              ? { aud: 'did:web:unowned.fixture.test' }
              : kind === 'wrongMethod'
                ? { lxm: DETAIL }
                : kind === 'missingMethod'
                  ? { lxm: null }
                  : { iss: A + '#atproto_labeler' }
      const result = await inbox.request(LIST, {
        bearer: await inbox.token(LIST, options),
      })
      expect(result.status).toBe(401)
      expect(result.body.reports).toBeUndefined()
    },
  )

  it('binds persisted read updates to the authenticated procedure method', async ({
    inbox,
  }) => {
    const response = await inbox.request(SEEN, {
      bearer: await inbox.token(LIST),
      body: { sections: ['reports'] },
    })
    expect(response.status).toBe(401)
    expect(
      (await inbox.pool.query('SELECT * FROM torah_appview.torah_inbox_seen'))
        .rowCount,
    ).toBe(0)
  })

  it('retains the existing alternate service audience and rejects unindexed accounts', async ({
    inbox,
  }) => {
    expect(
      (
        await inbox.request(LIST, {
          bearer: await inbox.token(LIST, {
            aud: 'did:web:inbox.fixture.test',
          }),
        })
      ).body,
    ).toEqual({ reports: [] })
    expect((await inbox.request(LIST, { actor: D })).status).toBe(403)
    expect(
      (await inbox.request(SEEN, { actor: D, body: { sections: ['reports'] } }))
        .status,
    ).toBe(403)
  })

  it.for(['account', 'record', 'message', 'conversation'] as const)(
    'returns the exact own %s reference and no invented disposition',
    async (kind, { inbox }) => {
      const subject = inbox.subjects[kind]
      const sent = await inbox.submit(
        subject(),
        A,
        'טעם הדיווח — reference only',
      )
      const list = await inbox.request(LIST)
      expect(list.status).toBe(200)
      expect(list.body.reports).toHaveLength(1)
      const view = list.body.reports[0]
      expect(view).toMatchObject({
        src: inbox.serviceDid,
        id: sent.id,
        reasonType,
        reason: sent.reason,
        subject: subject(),
        status: 'pending',
        isRead: false,
      })
      expect(view.updatedAt).toBe(view.createdAt)
      expect(new Date(view.createdAt).toISOString()).toBe(sent.createdAt)
      const detail = await inbox.request(DETAIL, { params: { id: sent.id } })
      expect(detail.status).toBe(200)
      const { isRead: _read, ...expected } = view
      expect(detail.body).toEqual({ report: expected })
      expect(detail.body.report.record).toBeUndefined()
      expect(detail.body.report.accountStatus).toBeUndefined()
      expect(detail.body.report.subjectStatus).toBeUndefined()
      expect(detail.body.resolution).toBeUndefined()
      expect(
        (await inbox.request(LIST, { params: { filter: 'pending' } })).body
          .reports,
      ).toHaveLength(1)
      expect(
        (await inbox.request(LIST, { params: { filter: 'resolved' } })).body,
      ).toEqual({ reports: [] })
    },
  )

  it('keeps empty reason text and strips copied extras even from an old stored reference', async ({
    inbox,
  }) => {
    const sent = await inbox.submit(inbox.subjects.account(), A, '')
    await inbox.pool.query(
      'UPDATE torah_appview.torah_report SET subject = subject || $1::jsonb WHERE id=$2',
      [
        JSON.stringify({
          text: 'old copied body',
          facets: [{ private: true }],
          nested: { secret: true },
        }),
        sent.id,
      ],
    )
    const detail = await inbox.request(DETAIL, { params: { id: sent.id } })
    expect(detail.body.report.reason).toBe('')
    expect(detail.body.report.subject).toEqual(inbox.subjects.account())
  })

  it('keeps only the owned historical receipt after a target is hidden or removed', async ({
    inbox,
  }) => {
    const sent = await inbox.submit(inbox.subjects.message())
    await inbox.pool.query(
      "DELETE FROM torah_appview.chat_member WHERE convo_id='inbox-ab' AND did=$1",
      [A],
    )
    await inbox.pool.query(
      "UPDATE torah_appview.chat_message SET deleted=TRUE,text='' WHERE id='inbox-message'",
    )
    const result = await inbox.request(DETAIL, { params: { id: sent.id } })
    expect(result.status).toBe(200)
    expect(result.body.report.subject).toEqual(inbox.subjects.message())
    expect(result.body.report.record).toBeUndefined()
    expect(JSON.stringify(result.body)).not.toContain('private message body')
  })

  it('makes foreign and missing IDs indistinguishable and denies staff preview', async ({
    inbox,
  }) => {
    const own = await inbox.submit(inbox.subjects.account(), A)
    const other = await inbox.submit(inbox.subjects.account(), B)
    expect(
      (await inbox.request(LIST)).body.reports.map((r: { id: number }) => r.id),
    ).toEqual([own.id])
    const foreign = await inbox.request(DETAIL, { params: { id: other.id } })
    const missing = await inbox.request(DETAIL, { params: { id: 999999 } })
    expect(foreign.status).toBe(400)
    expect(foreign.body).toEqual(missing.body)
    expect(foreign.body.error).toBe('NotFound')
    for (const method of [LIST, DETAIL]) {
      const denied = await inbox.request(method, {
        params: { did: B, ...(method === DETAIL ? { id: other.id } : {}) },
      })
      expect(denied.status).toBe(403)
    }
    expect(
      (await inbox.request(DETAIL, { params: { did: A, id: own.id } })).status,
    ).toBe(200)
  })

  it.for([
    'getUnreadCount',
    'getNotificationPreferences',
    'getAccountStatus',
    'listActionedSubjects',
  ])('keeps unsupported %s honest', async (name, { inbox }) => {
    const result = await inbox.request('tools.ozone.inbox.' + name)
    expect(result.status).toBe(501)
    expect(result.body.error).toBe('MethodNotImplemented')
    expect(result.body.unreadCounts).toBeUndefined()
  })
})

describe('scoped reporter keysets and persisted read watermarks', () => {
  it.for([
    ['createdAt', 'asc'],
    ['createdAt', 'desc'],
    ['updatedAt', 'asc'],
    ['updatedAt', 'desc'],
  ] as const)(
    'preserves microseconds and ID ties for %s %s',
    async ([sortField, sortDirection], { inbox }) => {
      const ids = []
      for (const at of [
        '2026-12-12T01:00:00.000001Z',
        '2026-12-12T01:00:00.000002Z',
        '2026-12-12T01:00:00.000002Z',
      ])
        ids.push(await inbox.fixtureReceipt(at))
      await inbox.fixtureReceipt('2026-12-12T01:00:00.000002Z', B)
      const found = []
      let cursor: string | undefined
      do {
        const page = await inbox.request(LIST, {
          params: {
            sortField,
            sortDirection,
            limit: 1,
            ...(cursor ? { cursor } : {}),
          },
        })
        expect(page.status).toBe(200)
        expect(page.body.reports).toHaveLength(1)
        found.push(page.body.reports[0].id)
        cursor = page.body.cursor
        expect(found.length).toBeLessThanOrEqual(3)
      } while (cursor)
      expect(found).toEqual(sortDirection === 'asc' ? ids : ids.reverse())
      expect(new Set(found).size).toBe(3)
    },
  )

  it('bounds default/maximum pages and rejects invalid limits', async ({
    inbox,
  }) => {
    await inbox.pool.query(
      `INSERT INTO torah_appview.torah_report (reported_by,reason_type,subject)
      SELECT $1,$2,$3::jsonb FROM generate_series(1,101)`,
      [A, reasonType, JSON.stringify(inbox.subjects.account())],
    )
    expect((await inbox.request(LIST)).body.reports).toHaveLength(50)
    const largest = await inbox.request(LIST, { params: { limit: 100 } })
    expect(largest.body.reports).toHaveLength(100)
    expect(
      (
        await inbox.request(LIST, {
          params: { limit: 100, cursor: largest.body.cursor },
        })
      ).body.reports,
    ).toHaveLength(1)
    // Canonical XRPC integer query decoding uses parseInt before validation.
    expect(
      (await inbox.request(LIST, { params: { limit: 1.5 } })).body.reports,
    ).toHaveLength(1)
    for (const limit of [0, 101, -1])
      expect((await inbox.request(LIST, { params: { limit } })).status).toBe(
        400,
      )
  })

  it('binds cursors to owner/filter/sort and rejects malformed positions', async ({
    inbox,
  }) => {
    await inbox.fixtureReceipt('2026-12-12T01:00:00.000001Z')
    await inbox.fixtureReceipt('2026-12-12T01:00:00.000002Z')
    const cursor = (await inbox.request(LIST, { params: { limit: 1 } })).body
      .cursor
    expect(
      (await inbox.request(LIST, { actor: B, params: { cursor } })).status,
    ).toBe(400)
    for (const [key, value] of [
      ['filter', 'pending'],
      ['sortField', 'createdAt'],
      ['sortDirection', 'asc'],
    ] as const)
      expect(
        (await inbox.request(LIST, { params: { cursor, [key]: value } }))
          .status,
      ).toBe(400)
    for (const invalid of [
      '***',
      cursor + '=',
      'a'.repeat(1501),
      Buffer.from('{}').toString('base64url'),
    ])
      expect(
        (await inbox.request(LIST, { params: { cursor: invalid } })).status,
      ).toBe(400)
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString())
    for (const change of [
      { id: '9007199254740992' },
      { time: '2026-02-30T01:00:00.000001Z' },
      { time: '0000-12-12T01:00:00.000001Z' },
    ]) {
      const invalid = Buffer.from(
        JSON.stringify({ ...decoded, ...change }),
      ).toString('base64url')
      expect(
        (await inbox.request(LIST, { params: { cursor: invalid } })).status,
      ).toBe(400)
    }
  })

  it('does not duplicate a descending page when another own receipt arrives', async ({
    inbox,
  }) => {
    const first = await inbox.fixtureReceipt('2026-12-12T01:00:00.000001Z')
    const second = await inbox.fixtureReceipt('2026-12-12T01:00:00.000002Z')
    const page = await inbox.request(LIST, { params: { limit: 1 } })
    expect(page.body.reports[0].id).toBe(second)
    await inbox.fixtureReceipt('2026-12-12T01:00:00.000003Z')
    const next = await inbox.request(LIST, {
      params: { limit: 1, cursor: page.body.cursor },
    })
    expect(next.body.reports.map((r: { id: number }) => r.id)).toEqual([first])
    expect(next.body.cursor).toBeUndefined()
  })

  it('persists report read state with exact microsecond boundaries and actor isolation', async ({
    inbox,
  }) => {
    const early = await inbox.fixtureReceipt('2026-12-12T01:00:00.000001Z')
    const later = await inbox.fixtureReceipt('2026-12-12T01:00:00.000002Z')
    await inbox.fixtureReceipt('2026-12-12T01:00:00.000001Z', B)
    const marked = await inbox.request(SEEN, {
      body: { sections: ['reports'], seenAt: '2026-12-12T01:00:00.000001Z' },
    })
    expect(marked.status).toBe(200)
    expect(marked.body.seenAt).toBe('2026-12-12T01:00:00.000001Z')
    const all = (await inbox.request(LIST)).body.reports
    expect(all.find((r: { id: number }) => r.id === early).isRead).toBe(true)
    expect(all.find((r: { id: number }) => r.id === later).isRead).toBe(false)
    expect(
      (
        await inbox.request(LIST, { params: { filter: 'unread' } })
      ).body.reports.map((r: { id: number }) => r.id),
    ).toEqual([later])
    expect(
      (await inbox.request(LIST, { actor: B })).body.reports[0].isRead,
    ).toBe(false)
  })

  it('clamps future time, never regresses and accepts duplicate reports sections once', async ({
    inbox,
  }) => {
    await inbox.submit()
    const before = Date.now()
    const marked = await inbox.request(SEEN, {
      body: {
        sections: ['reports', 'reports'],
        seenAt: '9999-12-31T23:59:59Z',
      },
    })
    expect(marked.status).toBe(200)
    expect(Date.parse(marked.body.seenAt)).toBeGreaterThanOrEqual(before)
    expect(Date.parse(marked.body.seenAt)).toBeLessThanOrEqual(Date.now())
    const old = await inbox.request(SEEN, {
      body: { sections: ['reports'], seenAt: '2000-01-01T00:00:00Z' },
    })
    expect(old.body.seenAt).toBe(marked.body.seenAt)
    expect(
      (await inbox.request(LIST, { params: { filter: 'unread' } })).body
        .reports,
    ).toEqual([])
    expect(
      (await inbox.pool.query('SELECT * FROM torah_appview.torah_inbox_seen'))
        .rowCount,
    ).toBe(1)
  })

  it('serializes concurrent watermark updates to their maximum', async ({
    inbox,
  }) => {
    const values = Array.from(
      { length: 12 },
      (_, i) => `2026-12-12T01:00:00.${String(i).padStart(6, '0')}Z`,
    ).reverse()
    const results = await Promise.all(
      values.map((seenAt) =>
        inbox.request(SEEN, { body: { sections: ['reports'], seenAt } }),
      ),
    )
    expect(results.every((r) => r.status === 200)).toBe(true)
    const last = await inbox.request(SEEN, {
      body: { sections: ['reports'], seenAt: values.at(-1) },
    })
    expect(last.body.seenAt).toBe(values[0])
    expect(
      (await inbox.pool.query('SELECT * FROM torah_appview.torah_inbox_seen'))
        .rowCount,
    ).toBe(1)
  })

  it('refuses unsupported mixed sections before persisting any partial state', async ({
    inbox,
  }) => {
    for (const sections of [
      ['subjects'],
      ['reports', 'subjects'],
      ['accountStatus'],
      ['unknown'],
    ]) {
      const result = await inbox.request(SEEN, { body: { sections } })
      expect(result.status).toBe(501)
      expect(result.body.error).toBe('MethodNotImplemented')
    }
    expect(
      (await inbox.pool.query('SELECT * FROM torah_appview.torah_inbox_seen'))
        .rowCount,
    ).toBe(0)
    expect((await inbox.request(SEEN, { body: { sections: [] } })).status).toBe(
      400,
    )
  })

  it('does not turn a failed watermark transaction into a success', async ({
    inbox,
  }) => {
    await inbox.pool
      .query(`CREATE FUNCTION torah_appview.inbox_fixture_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'owned inbox write failure'; END $$;
      CREATE TRIGGER inbox_fixture_failure BEFORE INSERT ON torah_appview.torah_inbox_seen FOR EACH ROW EXECUTE FUNCTION torah_appview.inbox_fixture_failure()`)
    const result = await inbox.request(SEEN, {
      body: { sections: ['reports'] },
    })
    expect(result.status).toBe(500)
    expect(
      (await inbox.pool.query('SELECT * FROM torah_appview.torah_inbox_seen'))
        .rowCount,
    ).toBe(0)
  })

  it('preserves receipts, seen state and legacy tables after a new SQL connection and repeated initialization', async ({
    inbox,
  }) => {
    const sent = await inbox.submit()
    await inbox.request(SEEN, { body: { sections: ['reports'] } })
    await inbox.reconnect()
    await initInboxTables(inbox.pool)
    await initReportTables(inbox.pool)
    expect(
      (await inbox.request(DETAIL, { params: { id: sent.id } })).body.report.id,
    ).toBe(sent.id)
    expect((await inbox.request(LIST)).body.reports[0].isRead).toBe(true)
    expect(
      (
        await inbox.pool.query(
          'SELECT sentinel FROM torah_appview.moderation_report',
        )
      ).rows,
    ).toEqual([{ sentinel: 'legacy evidence retained' }])
  })
})
