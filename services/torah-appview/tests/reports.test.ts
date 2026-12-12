import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { type Server, createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import express from 'express'
import { Pool } from 'pg'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest'
import { lexicons } from '@atproto/api'
import { TID } from '@atproto/common'
import { type Keypair, P256Keypair, Secp256k1Keypair } from '@atproto/crypto'
import { AuthRequiredError, createServiceJwt } from '@atproto/xrpc-server'
import { AuthVerifier } from '../../../packages/bsky/dist/auth/verifier.js'
import { cidForLex } from '../../../packages/lex/lex-cbor/dist/index.js'
import { createChatAuthenticator } from '../chat-auth.ts'
import { initChatTables } from '../chat.ts'
import { createReportsRouter, initReportTables } from '../reports.ts'

const A = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const B = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
const C = 'did:plc:cccccccccccccccccccccccc'
const D = 'did:plc:dddddddddddddddddddddddd'
const ALTERNATE_AUDIENCE = 'did:web:appview.report-fixture.test'
const METHOD = 'com.atproto.moderation.createReport'
const CONVO = 'report-convo-ab'
const MESSAGE = 'report-message-ab'
const URI = `at://${B}/app.bsky.feed.post/fixture`
const reason = 'com.atproto.moderation.defs#reasonOther'
const keys = new Map<string, Keypair>()
let pool: Pool
let server: Server
let url: string
let ownDid: `did:key:${string}`
let wrongKey: Keypair
let cid: string
let ownsSchema = false

async function token({
  iss = A,
  aud = ownDid,
  lxm = METHOD,
  exp,
  key,
}: {
  iss?: string
  aud?: string
  lxm?: string | null
  exp?: number
  key?: Keypair
} = {}) {
  const keypair = key ?? keys.get(iss.split('#')[0])!
  return createServiceJwt({ iss, aud, lxm, exp, keypair })
}

async function report(
  subject: unknown,
  options: {
    actor?: string
    bearer?: string | null
    reasonType?: string
    extra?: Record<string, unknown>
  } = {},
) {
  const bearer =
    options.bearer === undefined
      ? await token({ iss: options.actor ?? A })
      : options.bearer
  const response = await fetch(`${url}/xrpc/${METHOD}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({
      reasonType: options.reasonType ?? reason,
      subject,
      ...options.extra,
    }),
  })
  return {
    status: response.status,
    headers: response.headers,
    body: await response.json(),
  }
}

const account = (did = B) => ({ $type: 'com.atproto.admin.defs#repoRef', did })
const record = () => ({ $type: 'com.atproto.repo.strongRef', uri: URI, cid })
const message = () => ({
  $type: 'chat.bsky.convo.defs#messageRef',
  did: B,
  convoId: CONVO,
  messageId: MESSAGE,
})
const conversation = () => ({
  $type: 'chat.bsky.convo.defs#convoRef',
  did: B,
  convoId: CONVO,
})
const reportCount = async () =>
  (
    await pool.query(
      'SELECT count(*)::int AS count FROM torah_appview.torah_report',
    )
  ).rows[0].count

beforeAll(async () => {
  const connectionString = process.env.TORAH_REPORT_TEST_DATABASE_URL ?? ''
  const target = connectionString && new URL(connectionString)
  if (
    !target ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
    !/^\/torah_report_test(?:_[a-z0-9]+)?$/.test(target.pathname)
  )
    throw new Error(
      'TORAH_REPORT_TEST_DATABASE_URL must name a dedicated empty loopback report test database',
    )
  pool = new Pool({
    connectionString,
    max: 4,
    application_name: 'torah-local-report-tests',
  })
  const existing = await pool.query(
    "SELECT to_regnamespace('torah_appview') AS existing",
  )
  if (existing.rows[0].existing !== null)
    throw new Error(
      'Refusing to use an existing torah_appview schema for report tests',
    )
  for (const did of [A, B, C, D]) keys.set(did, await P256Keypair.create())
  keys.set(B, await Secp256k1Keypair.create())
  wrongKey = await P256Keypair.create()
  ownDid = (await Secp256k1Keypair.create()).did() as typeof ownDid
  cid = (await cidForLex({ text: 'synthetic indexed post' })).toString()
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
    ownDid,
    alternateAudienceDids: [ALTERNATE_AUDIENCE],
    modServiceDid: ownDid,
    adminPasses: [],
  })
  const app = express()
  app.use(createReportsRouter({ pool }, createChatAuthenticator(verifier)))
  server = createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

beforeEach(async () => {
  await pool.query('CREATE SCHEMA torah_appview')
  ownsSchema = true
  await pool.query(`
    CREATE TABLE torah_appview.actor (did TEXT PRIMARY KEY, handle TEXT, "takedownRef" TEXT, "upstreamStatus" TEXT);
    CREATE TABLE torah_appview.record (uri TEXT PRIMARY KEY, cid TEXT NOT NULL, did TEXT NOT NULL, json TEXT NOT NULL, "takedownRef" TEXT);
  `)
  await initChatTables(pool)
  await initReportTables(pool)
  for (const did of [A, B, C])
    await pool.query('INSERT INTO torah_appview.actor (did) VALUES ($1)', [did])
  await pool.query(
    'INSERT INTO torah_appview.record (uri, cid, did, json) VALUES ($1, $2, $3, $4)',
    [
      URI,
      cid,
      B,
      JSON.stringify({ text: 'synthetic post body must not be copied' }),
    ],
  )
  await pool.query(
    'INSERT INTO torah_appview.chat_convo (id, rev) VALUES ($1, $2)',
    [CONVO, TID.nextStr()],
  )
  for (const did of [A, B])
    await pool.query(
      "INSERT INTO torah_appview.chat_member (convo_id, did, status) VALUES ($1, $2, 'accepted')",
      [CONVO, did],
    )
  await pool.query(
    'INSERT INTO torah_appview.chat_message (id, convo_id, sender_did, rev, text) VALUES ($1, $2, $3, $4, $5)',
    [
      MESSAGE,
      CONVO,
      B,
      TID.nextStr(),
      'synthetic private body must not be copied',
    ],
  )
})

afterEach(async () => {
  if (!ownsSchema) return
  const activity = await pool.query(
    "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'",
  )
  expect(activity.rows[0].count).toBe(0)
  await pool.query('DROP SCHEMA torah_appview CASCADE')
  ownsSchema = false
})

afterAll(async () => {
  if (server) {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  }
  if (pool) {
    if (ownsSchema) await pool.query('DROP SCHEMA torah_appview CASCADE')
    await pool.end()
  }
})

describe('authenticated private local report receipts', () => {
  it.each([
    ['account', account],
    ['record', record],
    ['message', message],
    ['conversation', conversation],
  ])(
    'stores a real %s receipt with verified reporter identity and only reference fields',
    async (_name, makeSubject) => {
      const subject = makeSubject()
      const result = await report(
        { ...subject, body: 'untrusted extra body must not persist' },
        {
          extra: {
            reason: 'דיווח בדיקה מבודד',
            reportedBy: C,
            modTool: {
              name: 'torah-test-fixture',
              meta: { screen: 'isolated' },
            },
          },
        },
      )
      expect(result.status).toBe(200)
      expect(result.headers.get('cache-control')).toBe('no-store')
      expect(result.body).toMatchObject({
        reasonType: reason,
        subject,
        reportedBy: A,
        reason: 'דיווח בדיקה מבודד',
      })
      expect(Number.isSafeInteger(result.body.id)).toBe(true)
      expect(new Date(result.body.createdAt).toISOString()).toBe(
        result.body.createdAt,
      )
      expect(result.body.subject).toEqual(subject)
      lexicons.assertValidXrpcOutput(METHOD, result.body)
      const saved = (
        await pool.query(
          'SELECT reported_by, subject, mod_tool FROM torah_appview.torah_report WHERE id = $1',
          [result.body.id],
        )
      ).rows[0]
      expect(saved).toEqual({
        reported_by: A,
        subject,
        mod_tool: { name: 'torah-test-fixture', meta: { screen: 'isolated' } },
      })
      expect(JSON.stringify(saved)).not.toContain('body must not')
      expect(await reportCount()).toBe(1)
    },
  )

  it('accepts the existing alternate audience and a Secp256k1 account token', async () => {
    const result = await report(account(A), {
      bearer: await token({ iss: B, aud: ALTERNATE_AUDIENCE }),
    })
    expect(result.status).toBe(200)
    expect(result.body.reportedBy).toBe(B)
  })

  it.each([
    'com.atproto.moderation.defs#reasonSpam',
    'tools.ozone.report.defs#reasonHarassmentTargeted',
  ])('retains the pinned old/new reason type %s', async (reasonType) => {
    const result = await report(account(), { reasonType })
    expect(result.status).toBe(200)
    expect(result.body.reasonType).toBe(reasonType)
  })

  it('allows inactive indexed accounts to report an indexed taken-down target', async () => {
    await pool.query(
      'UPDATE torah_appview.actor SET "upstreamStatus" = $1 WHERE did = $2',
      ['deactivated', A],
    )
    await pool.query(
      'UPDATE torah_appview.actor SET "takedownRef" = $1 WHERE did = $2',
      ['isolated-takedown', B],
    )
    expect((await report(account())).status).toBe(200)
  })

  it.each([
    ['missing token', async () => null],
    ['malformed token', async () => 'not-a-jwt'],
    ['wrong signature', async () => token({ key: wrongKey })],
    [
      'wrong audience',
      async () => token({ aud: 'did:web:other.example.test' }),
    ],
    ['wrong method', async () => token({ lxm: 'chat.bsky.convo.sendMessage' })],
    ['absent method scope', async () => token({ lxm: null })],
    [
      'expired token',
      async () => token({ exp: Math.floor(Date.now() / 1000) - 3600 }),
    ],
    ['labeler issuer', async () => token({ iss: `${A}#atproto_labeler` })],
  ])(
    'rejects %s before any report row is written',
    async (_name, makeToken) => {
      expect(
        (await report(account(), { bearer: await makeToken() })).status,
      ).toBe(401)
      expect(await reportCount()).toBe(0)
    },
  )

  it('rejects a correctly signed account that is not in the independent local index', async () => {
    expect((await report(account(), { actor: D })).status).toBe(403)
    expect(await reportCount()).toBe(0)
  })

  it.each([
    ['unknown account', () => account(D)],
    [
      'unknown record',
      () => ({ ...record(), uri: `at://${B}/app.bsky.feed.post/missing` }),
    ],
    [
      'stale record CID',
      () => ({
        ...record(),
        cid: 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku',
      }),
    ],
  ])(
    'rejects %s without storing a false receipt',
    async (_name, makeSubject) => {
      const result = await report(makeSubject())
      expect(result.status).toBe(400)
      expect(result.body.error).toBe('SubjectNotFound')
      expect(await reportCount()).toBe(0)
    },
  )

  it.each([
    ['unknown union arm', () => ({ $type: 'example.test#unknown', did: B })],
    ['malformed chat identity', () => ({ ...message(), did: 'not-a-did' })],
    [
      'missing message ID',
      () => ({
        $type: 'chat.bsky.convo.defs#messageRef',
        did: B,
        convoId: CONVO,
      }),
    ],
    ['invalid CID', () => ({ ...record(), cid: 'not-a-cid' })],
  ])(
    'rejects %s through pinned input/subject validation',
    async (_name, makeSubject) => {
      expect((await report(makeSubject())).status).toBe(400)
      expect(await reportCount()).toBe(0)
    },
  )

  it('enforces the reason grapheme limit and the standard bounded JSON body', async () => {
    expect(
      (await report(account(), { extra: { reason: 'א'.repeat(2001) } })).status,
    ).toBe(400)
    const oversized = await report(account(), {
      extra: { modTool: { name: 'fixture', meta: 'x'.repeat(110 * 1024) } },
    })
    expect(oversized.status).toBe(413)
    expect(await reportCount()).toBe(0)
  })

  it.each([
    ['nonmember', async () => ({ actor: C })],
    [
      'wrong conversation',
      async () => ({
        subject: { ...message(), convoId: 'not-this-conversation' },
      }),
    ],
    ['wrong sender', async () => ({ subject: { ...message(), did: C } })],
    [
      'hidden message',
      async () => {
        await pool.query(
          'INSERT INTO torah_appview.chat_message_hidden (message_id, did, rev) VALUES ($1, $2, $3)',
          [MESSAGE, A, TID.nextStr()],
        )
        return {}
      },
    ],
    [
      'globally deleted message',
      async () => {
        await pool.query(
          'UPDATE torah_appview.chat_message SET deleted = TRUE WHERE id = $1',
          [MESSAGE],
        )
        return {}
      },
    ],
    [
      'left conversation',
      async () => {
        await pool.query(
          'DELETE FROM torah_appview.chat_member WHERE convo_id = $1 AND did = $2',
          [CONVO, A],
        )
        return {}
      },
    ],
    [
      'deleted chat account',
      async () => {
        await pool.query(
          'INSERT INTO torah_appview.chat_deleted_account (did, rev) VALUES ($1, $2)',
          [A, TID.nextStr()],
        )
        return {}
      },
    ],
  ] as const)(
    'rejects a private message report for %s without exposing whether the target exists',
    async (_name, prepare) => {
      const options = (await prepare()) as { actor?: string; subject?: unknown }
      const result = await report(options.subject ?? message(), {
        actor: options.actor,
      })
      expect(result.status).toBe(403)
      expect(result.body.error).toBe('Forbidden')
      expect(result.body.message).toBe('Report subject is unavailable')
      expect(await reportCount()).toBe(0)
    },
  )

  it('binds a conversation report DID to a member of that same conversation', async () => {
    const result = await report({ ...conversation(), did: C })
    expect(result.status).toBe(403)
    expect(await reportCount()).toBe(0)
  })

  it('does not advance chat revisions or copy message content when accepting a report', async () => {
    const before = (
      await pool.query('SELECT rev FROM torah_appview.chat_log_head')
    ).rows
    expect((await report(message())).status).toBe(200)
    expect(
      (await pool.query('SELECT rev FROM torah_appview.chat_log_head')).rows,
    ).toEqual(before)
    expect(
      (await pool.query('SELECT * FROM torah_appview.chat_event')).rowCount,
    ).toBe(0)
    expect(
      JSON.stringify(
        (await pool.query('SELECT * FROM torah_appview.torah_report')).rows,
      ),
    ).not.toContain('synthetic private body')
  })

  it('waits for a pending privacy mutation and rejects a message hidden before that mutation commits', async () => {
    const locker = await pool.connect()
    let pending: ReturnType<typeof report> | undefined
    try {
      await locker.query('BEGIN')
      await locker.query(
        'SELECT rev FROM torah_appview.chat_log_head FOR UPDATE',
      )
      pending = report(message())
      const deadline = Date.now() + 2000
      let waiting = false
      while (!waiting && Date.now() < deadline) {
        const activity = await pool.query(
          "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%chat_log_head%FOR SHARE%'",
        )
        waiting = activity.rows[0].count > 0
        if (!waiting) await delay(20)
      }
      expect(waiting).toBe(true)
      await locker.query(
        'INSERT INTO torah_appview.chat_message_hidden (message_id, did, rev) VALUES ($1, $2, $3)',
        [MESSAGE, A, TID.nextStr()],
      )
      await locker.query('COMMIT')
      expect((await pending).status).toBe(403)
      expect(await reportCount()).toBe(0)
    } finally {
      await locker.query('ROLLBACK')
      locker.release()
      await pending
    }
  })

  it('fails closed if the chat serialization head is unavailable', async () => {
    await pool.query('DELETE FROM torah_appview.chat_log_head')
    expect((await report(message())).status).toBe(500)
    expect(await reportCount()).toBe(0)
  })

  it('rolls back a rejected SQL insert and accepts a later clean retry', async () => {
    await pool.query(`
      CREATE FUNCTION torah_appview.reject_report() RETURNS TRIGGER AS $$ BEGIN RAISE EXCEPTION 'isolated report insert rejection'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER report_rejection BEFORE INSERT ON torah_appview.torah_report FOR EACH ROW EXECUTE FUNCTION torah_appview.reject_report();
    `)
    expect((await report(account())).status).toBe(500)
    expect(await reportCount()).toBe(0)
    await pool.query(
      'DROP TRIGGER report_rejection ON torah_appview.torah_report',
    )
    expect((await report(account())).status).toBe(200)
    expect(await reportCount()).toBe(1)
  })

  it('retains an accepted receipt when its indexed subject is later deleted and through a separate process reinitialization', async () => {
    const result = await report(record())
    expect(result.status).toBe(200)
    await pool.query('DELETE FROM torah_appview.record WHERE uri = $1', [URI])
    const run = promisify(execFile)
    const { stdout } = await run(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import pg from 'pg';
      import { initReportTables } from './dist/reports.js';
      const pool = new pg.Pool({connectionString: process.env.TORAH_REPORT_TEST_DATABASE_URL, max:1});
      try {
        await initReportTables(pool);
        const result = await pool.query('SELECT id::text, reported_by, subject FROM torah_appview.torah_report WHERE id=$1', [process.env.TORAH_REPORT_TEST_ID]);
        process.stdout.write(JSON.stringify(result.rows));
      } finally { await pool.end(); }
    `,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, TORAH_REPORT_TEST_ID: String(result.body.id) },
        timeout: 10000,
      },
    )
    expect(JSON.parse(stdout)).toEqual([
      { id: String(result.body.id), reported_by: A, subject: record() },
    ])
    expect((await report(record())).status).toBe(400)
    expect(await reportCount()).toBe(1)
  })

  it('preserves the upstream legacy report table and data while creating only Torah-owned receipts', async () => {
    await pool.query(`
      CREATE TABLE torah_appview.moderation_report (
        id SERIAL PRIMARY KEY, "subjectType" VARCHAR NOT NULL, "subjectDid" VARCHAR NOT NULL,
        "subjectUri" VARCHAR, "subjectCid" VARCHAR, "reasonType" VARCHAR NOT NULL,
        reason TEXT, "reportedByDid" VARCHAR NOT NULL, "createdAt" VARCHAR NOT NULL
      );
    `)
    await pool.query(
      'INSERT INTO torah_appview.moderation_report ("subjectType", "subjectDid", "reasonType", reason, "reportedByDid", "createdAt") VALUES ($1, $2, $3, $4, $5, $6)',
      [
        'account',
        B,
        reason,
        'preserved historical fixture report',
        A,
        '2026-01-01T00:00:00.000Z',
      ],
    )
    const previous = (
      await pool.query('SELECT * FROM torah_appview.moderation_report')
    ).rows
    await initReportTables(pool)
    const result = await report(account())
    expect(result.status).toBe(200)
    expect(await reportCount()).toBe(1)
    expect(
      (await pool.query('SELECT * FROM torah_appview.moderation_report')).rows,
    ).toEqual(previous)
  })

  it('does not expose a report listing and rejects a GET mutation', async () => {
    expect((await report(account())).status).toBe(200)
    const get = await fetch(`${url}/xrpc/${METHOD}`, {
      headers: { authorization: `Bearer ${await token()}` },
    })
    expect(get.status).toBe(400)
    const list = await fetch(
      `${url}/xrpc/com.atproto.moderation.getReport?id=1`,
      { headers: { authorization: `Bearer ${await token({ iss: C })}` } },
    )
    expect(list.status).toBe(404)
    expect(await reportCount()).toBe(1)
  })
})
