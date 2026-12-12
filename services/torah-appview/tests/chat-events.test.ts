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
  test,
} from 'vitest'
import { TID } from '@atproto/common'
import { isValidTid } from '@atproto/syntax'
import { lexicons } from '../../../packages/api/dist/client/lexicons.js'
import {
  createChatRouter,
  getOrCreateDirectConvo,
  initChatTables,
  withChatTransaction,
} from '../chat.ts'

const A = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const B = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
const C = 'did:plc:cccccccccccccccccccccccc'
let pool: Pool
let server: Server
let baseUrl: string
let connectionString: string
let ownsSchema = false

beforeAll(async () => {
  connectionString = process.env.TORAH_CHAT_EVENTS_TEST_DATABASE_URL ?? ''
  const target = connectionString && new URL(connectionString)
  if (
    !target ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
    !/^\/torah_chat_events_test(?:_[a-z0-9]+)?$/.test(target.pathname)
  ) {
    throw new Error(
      'TORAH_CHAT_EVENTS_TEST_DATABASE_URL must name a dedicated loopback torah_chat_events_test database',
    )
  }
  pool = new Pool({
    connectionString,
    max: 6,
    application_name: 'torah-chat-events-tests',
  })
  const existing = await pool.query(
    "SELECT to_regnamespace('torah_appview') AS existing",
  )
  if (existing.rows[0].existing !== null) {
    throw new Error(
      'Refusing to test in a database with an existing torah_appview schema',
    )
  }
  const app = express()
  // @NOTE Authentication itself is covered by the real-verifier security suite.
  // This loopback fixture assigns only the three synthetic actors below.
  app.use(
    createChatRouter({ pool }, async (req) => {
      const did = req.get('x-fixture-actor')
      if (did !== A && did !== B && did !== C)
        throw new Error('Unknown fixture actor')
      return did
    }),
  )
  server = createServer(app)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

beforeEach(async () => {
  await pool.query('CREATE SCHEMA torah_appview')
  ownsSchema = true
  await pool.query(`
    CREATE TABLE torah_appview.actor (did TEXT PRIMARY KEY, handle TEXT, "takedownRef" TEXT, "upstreamStatus" TEXT);
    CREATE TABLE torah_appview.actor_block (creator TEXT NOT NULL, "subjectDid" TEXT NOT NULL);
    CREATE TABLE torah_appview.follow (creator TEXT NOT NULL, "subjectDid" TEXT NOT NULL);
    CREATE TABLE torah_appview.record (uri TEXT PRIMARY KEY, json TEXT NOT NULL, "takedownRef" TEXT);
    CREATE TABLE torah_appview.list_block (creator TEXT NOT NULL, "subjectUri" TEXT NOT NULL);
    CREATE TABLE torah_appview.list_item ("subjectDid" TEXT NOT NULL, "listUri" TEXT NOT NULL);
  `)
  await initChatTables(pool)
  for (const did of [A, B, C]) {
    await pool.query(
      'INSERT INTO torah_appview.actor (did, handle) VALUES ($1, $2)',
      [did, 'fixture.test'],
    )
    await pool.query(
      'INSERT INTO torah_appview.record (uri, json) VALUES ($1, $2)',
      [
        `at://${did}/chat.bsky.actor.declaration/self`,
        JSON.stringify({ allowIncoming: 'all' }),
      ],
    )
  }
})

afterEach(async () => {
  if (ownsSchema) {
    await pool.query('DROP SCHEMA torah_appview CASCADE')
    ownsSchema = false
  }
})

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
      server.closeAllConnections()
    })
  }
  await pool?.end()
})

async function request(
  did: string,
  method: string,
  nsid: string,
  body?: unknown,
  query: Record<string, string> = {},
) {
  const methodId = nsid.startsWith('chat.bsky.')
    ? nsid
    : `chat.bsky.convo.${nsid}`
  const url = new URL(`/xrpc/${methodId}`, baseUrl)
  url.search = new URLSearchParams(query).toString()
  const response = await fetch(url, {
    method,
    headers: {
      'x-fixture-actor': did,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

async function createConvo(
  caller = A,
  recipient = B,
  legacyAccepted = true,
): Promise<string> {
  const result = await request(caller, 'POST', 'getConvoForMembers', {
    members: [recipient],
  })
  expect(result.status).toBe(200)
  // Existing regression fixtures represent conversations accepted before this
  // migration. Request lifecycle cases opt out to exercise real new pairs.
  if (legacyAccepted) {
    await pool.query(
      "UPDATE torah_appview.chat_member SET status = 'accepted' WHERE convo_id = $1",
      [result.body.convo.id],
    )
  }
  return result.body.convo.id
}

async function send(convoId: string, text = 'מקור בדיקה synthetic fixture') {
  const result = await request(A, 'POST', 'sendMessage', {
    convoId,
    message: { text },
  })
  expect(result.status).toBe(200)
  return result.body
}

async function readLog(did: string, cursor?: string) {
  const result = await request(
    did,
    'GET',
    'getLog',
    undefined,
    cursor ? { cursor } : {},
  )
  expect(result.status).toBe(200)
  return result.body
}

describe('durable chat delivery', () => {
  it('initializes an empty actor without discarding the first event and reuses existing conversations', async () => {
    const initial = await readLog(B)
    expect(initial).toEqual({ cursor: '2222222222222', logs: [] })
    const convoId = await createConvo()
    const replay = await readLog(B, initial.cursor)
    expect(replay.logs).toHaveLength(1)
    expect(replay.logs[0]).toMatchObject({
      $type: 'chat.bsky.convo.defs#logBeginConvo',
      convoId,
    })
    expect(isValidTid(replay.logs[0].rev)).toBe(true)
    expect(replay.cursor).toBe(replay.logs[0].rev)
    expect(await readLog(B)).toEqual({ cursor: replay.cursor, logs: [] })
    expect(await createConvo(B, A)).toBe(convoId)
    expect((await readLog(B, replay.cursor)).logs).toEqual([])
    expect(await readLog(C)).toEqual({ cursor: '2222222222222', logs: [] })
  })

  it('replays committed messages after an actual router process restart, retaining a future legacy revision', async () => {
    const convoId = await createConvo()
    const futureRev = TID.fromTime((Date.now() + 60_000) * 1000, 0).toString()
    await pool.query(
      'UPDATE torah_appview.chat_convo SET rev = $1 WHERE id = $2',
      [futureRev, convoId],
    )
    await pool.query('DELETE FROM torah_appview.chat_log_head')
    await initChatTables(pool)
    const cursor = (await readLog(B)).cursor
    const first = await send(convoId, 'before restart')
    expect(first.rev > futureRev).toBe(true)
    const moduleUrl = new URL('../chat.ts', import.meta.url).href
    const script = `
      import express from 'express';
      import { createServer } from 'node:http';
      import { once } from 'node:events';
      import pg from 'pg';
      import { createChatRouter, getChatLog, initChatTables } from ${JSON.stringify(moduleUrl)};
      const pool = new pg.Pool({ connectionString: process.env.TORAH_CHAT_EVENTS_TEST_DATABASE_URL });
      await initChatTables(pool);
      const app = express();
      app.use(createChatRouter({ pool }, async () => ${JSON.stringify(A)}));
      const server = createServer(app);
      server.listen(0, '127.0.0.1'); await once(server, 'listening');
      try {
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/xrpc/chat.bsky.convo.sendMessage', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ convoId: ${JSON.stringify(convoId)}, message: { text: 'after restart' } }),
        });
        if (response.status !== 200) throw new Error('Restart fixture send failed');
        const message = await response.json();
        const log = await getChatLog(pool, ${JSON.stringify(B)}, ${JSON.stringify(cursor)});
        console.log(JSON.stringify({ id: message.id, rev: message.rev, revisions: log.logs.map(event => event.rev) }));
      } finally {
        server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await pool.end();
      }
    `
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '--eval', script],
      {
        env: {
          ...process.env,
          TORAH_CHAT_EVENTS_TEST_DATABASE_URL: connectionString,
        },
        timeout: 15_000,
      },
    )
    const restarted = JSON.parse(stdout)
    expect(restarted.rev > first.rev).toBe(true)
    expect(restarted.revisions).toEqual([first.rev, restarted.rev])
    const replay = await readLog(B, first.rev)
    expect(
      replay.logs.map((event: { message: { id: string } }) => event.message.id),
    ).toEqual([restarted.id])
    expect((await readLog(B, replay.cursor)).logs).toEqual([])
  }, 20_000)

  it('serializes different connections until commit so a polling client cannot skip an earlier transaction', async () => {
    let release: () => void = () => {}
    let entered: (id: string) => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const ready = new Promise<string>((resolve) => {
      entered = resolve
    })
    const first = withChatTransaction(pool, async (transaction) => {
      const id = await getOrCreateDirectConvo(transaction, A, B)
      entered(id)
      await gate
      return id
    })
    const convoId = await ready
    const second = request(A, 'POST', 'sendMessage', {
      convoId,
      message: { text: 'second transaction' },
    })
    let secondResult: Awaited<typeof second> | undefined
    try {
      const deadline = Date.now() + 3_000
      let blocked = false
      while (Date.now() < deadline) {
        const waiting = await pool.query(`
          SELECT COUNT(*)::int AS count FROM pg_stat_activity
          WHERE application_name = 'torah-chat-events-tests'
            AND wait_event_type = 'Lock' AND query LIKE '%chat_log_head%FOR UPDATE%'
        `)
        if (waiting.rows[0].count > 0) {
          blocked = true
          break
        }
        await delay(20)
      }
      expect(blocked).toBe(true)
      expect((await readLog(B, '2222222222222')).logs).toEqual([])
    } finally {
      release()
      await first
      secondResult = await second
    }
    expect(secondResult?.status).toBe(200)
    const replay = await readLog(B, '2222222222222')
    expect(replay.logs.map((event: { $type: string }) => event.$type)).toEqual([
      'chat.bsky.convo.defs#logBeginConvo',
      'chat.bsky.convo.defs#logCreateMessage',
    ])
    expect(replay.logs[1].rev > replay.logs[0].rev).toBe(true)
  }, 10_000)

  it('pages 205 events exactly once using only event revisions like the native client', async () => {
    const convoId = await createConvo()
    let cursor = (await readLog(B)).cursor
    const expected: string[] = []
    for (const count of [100, 100, 5]) {
      const result = await request(A, 'POST', 'sendMessageBatch', {
        items: Array.from({ length: count }, (_, i) => ({
          convoId,
          message: { text: `fixture ${expected.length + i}` },
        })),
      })
      expect(result.status).toBe(200)
      expected.push(
        ...result.body.items.map((message: { id: string }) => message.id),
      )
    }
    const actual: string[] = []
    for (const size of [100, 100, 5, 0]) {
      const result = await readLog(B, cursor)
      expect(result.logs).toHaveLength(size)
      for (const event of result.logs) {
        expect(isValidTid(event.rev)).toBe(true)
        expect(event.rev > cursor).toBe(true)
        cursor = event.rev
        actual.push(event.message.id)
      }
    }
    expect(actual).toEqual(expected)
    expect(new Set(actual).size).toBe(205)
  }, 15_000)

  it('keeps concurrent operations within one transaction distinct when the persisted head is ahead of the clock', async () => {
    const futureRev = TID.fromTime((Date.now() + 60_000) * 1000, 0).toString()
    await pool.query('UPDATE torah_appview.chat_log_head SET rev = $1', [
      futureRev,
    ])
    await withChatTransaction(pool, async (transaction) => {
      await Promise.all([
        getOrCreateDirectConvo(transaction, A, B),
        getOrCreateDirectConvo(transaction, A, C),
      ])
    })
    const replay = await readLog(A, futureRev)
    expect(replay.logs).toHaveLength(2)
    expect(replay.logs[0].rev > futureRev).toBe(true)
    expect(replay.logs[1].rev > replay.logs[0].rev).toBe(true)
  })

  it('delivers read and mute state only to the actor who changed it', async () => {
    const convoId = await createConvo()
    const message = await send(convoId)
    const cursor = message.rev
    for (const nsid of ['muteConvo', 'unmuteConvo', 'updateRead']) {
      const result = await request(A, 'POST', nsid, {
        convoId,
        messageId: message.id,
      })
      expect(result.status).toBe(200)
    }
    const own = await readLog(A, cursor)
    expect(own.logs.map((event: { $type: string }) => event.$type)).toEqual([
      'chat.bsky.convo.defs#logMuteConvo',
      'chat.bsky.convo.defs#logUnmuteConvo',
      'chat.bsky.convo.defs#logReadConvo',
    ])
    expect(own.logs[2].message.id).toBe(message.id)
    expect((await readLog(B, cursor)).logs).toEqual([])
    expect((await readLog(C, '2222222222222')).logs).toEqual([])
  })

  it('retains a content-free own leave marker and does not replay old deliveries on rejoin', async () => {
    const convoId = await createConvo()
    await send(convoId, 'old fixture content')
    const left = await request(A, 'POST', 'leaveConvo', { convoId })
    expect(left.status).toBe(200)
    expect((await readLog(A, '2222222222222')).logs).toEqual([
      {
        $type: 'chat.bsky.convo.defs#logLeaveConvo',
        convoId,
        rev: left.body.rev,
      },
    ])
    expect(
      (await request(A, 'GET', 'getMessages', undefined, { convoId })).status,
    ).toBe(403)
    expect((await readLog(B, left.body.rev)).logs).toEqual([])
    expect(await createConvo()).toBe(convoId)
    const fresh = await send(convoId, 'new fixture content')
    const replay = await readLog(A, left.body.rev)
    expect(replay.logs.map((event: { $type: string }) => event.$type)).toEqual([
      'chat.bsky.convo.defs#logBeginConvo',
      'chat.bsky.convo.defs#logCreateMessage',
    ])
    expect(replay.logs[1].message.id).toBe(fresh.id)
    expect(JSON.stringify(replay)).not.toContain('old fixture content')
  })

  it('hydrates a deleted message as a tombstone without retaining its body in the event store', async () => {
    const convoId = await createConvo()
    const cursor = (await readLog(B)).cursor
    const message = await send(convoId, 'fixture removed content')
    await pool.query(
      'UPDATE torah_appview.chat_message SET deleted = TRUE WHERE id = $1',
      [message.id],
    )
    const event = (await readLog(B, cursor)).logs[0]
    expect(event.message).toEqual({
      $type: 'chat.bsky.convo.defs#deletedMessageView',
      id: message.id,
      rev: message.rev,
      sender: { did: A },
      sentAt: message.sentAt,
    })
  })

  it('rolls back the message, revision and every delivery when appending a recipient fails', async () => {
    const convoId = await createConvo()
    const before = await pool.query(
      'SELECT rev FROM torah_appview.chat_log_head',
    )
    const cursor = (await readLog(B)).cursor
    await pool.query(`
      CREATE FUNCTION torah_appview.reject_fixture_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture delivery failure'; END; $$;
      CREATE TRIGGER reject_fixture_delivery BEFORE INSERT ON torah_appview.chat_event_recipient
      FOR EACH ROW WHEN (NEW.did = '${B}') EXECUTE FUNCTION torah_appview.reject_fixture_delivery();
    `)
    const result = await request(A, 'POST', 'sendMessage', {
      convoId,
      message: { text: 'rolled back' },
    })
    expect(result.status).toBe(500)
    expect(result.body.message).toBe('Unable to process chat request')
    expect(
      (
        await pool.query(
          'SELECT COUNT(*)::int AS count FROM torah_appview.chat_message',
        )
      ).rows[0].count,
    ).toBe(0)
    expect(
      (await pool.query('SELECT rev FROM torah_appview.chat_log_head')).rows,
    ).toEqual(before.rows)
    expect((await readLog(A, cursor)).logs).toEqual([])
    expect((await readLog(B, cursor)).logs).toEqual([])
  })

  it('rolls back the entire batch if a later message cannot be stored', async () => {
    const convoId = await createConvo()
    const cursor = (await readLog(B)).cursor
    await pool.query(`
      CREATE FUNCTION torah_appview.reject_fixture_message() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture message failure'; END; $$;
      CREATE TRIGGER reject_fixture_message BEFORE INSERT ON torah_appview.chat_message
      FOR EACH ROW WHEN (NEW.text = 'fixture failure') EXECUTE FUNCTION torah_appview.reject_fixture_message();
    `)
    const result = await request(A, 'POST', 'sendMessageBatch', {
      items: [
        { convoId, message: { text: 'first fixture' } },
        { convoId, message: { text: 'fixture failure' } },
      ],
    })
    expect(result.status).toBe(500)
    expect(
      (
        await pool.query(
          'SELECT COUNT(*)::int AS count FROM torah_appview.chat_message',
        )
      ).rows[0].count,
    ).toBe(0)
    expect((await readLog(B, cursor)).logs).toEqual([])
  })
})

describe('chat keyset pagination', () => {
  it('accepts an event before initial history and preserves its bound in later opaque pages', async () => {
    const convoId = await createConvo()
    const older = [
      await send(convoId, 'older one'),
      await send(convoId, 'older two'),
    ]
    const firehoseMessage = await send(convoId, 'arrived on the firehose first')
    const first = await request(A, 'GET', 'getMessages', undefined, {
      convoId,
      cursor: firehoseMessage.rev,
      limit: '1',
    })
    expect(first.status).toBe(200)
    expect(first.body.messages.map((m: { id: string }) => m.id)).toEqual([
      older[1].id,
    ])
    expect(typeof first.body.cursor).toBe('string')
    expect(isValidTid(first.body.cursor)).toBe(false)
    const later = await send(convoId, 'later write with a regressed wall clock')
    await pool.query(
      'UPDATE torah_appview.chat_message SET sent_at = $1 WHERE id = $2',
      ['2025-01-01T00:00:00Z', later.id],
    )
    const second = await request(A, 'GET', 'getMessages', undefined, {
      convoId,
      cursor: first.body.cursor,
      limit: '1',
    })
    expect(second.status).toBe(200)
    expect(second.body.messages.map((m: { id: string }) => m.id)).toEqual([
      older[0].id,
    ])
    expect(second.body.cursor).toBeUndefined()
    const other = await createConvo(A, C)
    expect(
      (
        await request(A, 'GET', 'getMessages', undefined, {
          convoId: other,
          cursor: firehoseMessage.rev,
        })
      ).status,
    ).toBe(400)
  })

  test.each(['muteConvo', 'updateRead'])(
    'loads history when %s is the first firehose event',
    async (method) => {
      const convoId = await createConvo()
      const message = await send(convoId)
      const event = await request(A, 'POST', method, { convoId })
      expect(event.status).toBe(200)
      const history = await request(A, 'GET', 'getMessages', undefined, {
        convoId,
        cursor: event.body.convo.rev,
      })
      expect(history.status).toBe(200)
      expect(history.body.messages.map((m: { id: string }) => m.id)).toEqual([
        message.id,
      ])
      expect(
        (
          await request(B, 'GET', 'getMessages', undefined, {
            convoId,
            cursor: event.body.convo.rev,
          })
        ).status,
      ).toBe(400)
    },
  )

  it('keeps microsecond timestamp and ID ties across history pages, excluding deleted messages', async () => {
    const convoId = await createConvo()
    for (const [id, at, deleted] of [
      ['m_c', '2026-01-01T00:00:00.000003Z', false],
      ['m_b', '2026-01-01T00:00:00.000002Z', false],
      ['m_a', '2026-01-01T00:00:00.000002Z', false],
      ['m_0', '2026-01-01T00:00:00.000001Z', false],
      ['m_deleted', '2026-01-01T00:00:00.000002Z', true],
    ]) {
      await pool.query(
        `INSERT INTO torah_appview.chat_message
        (id, convo_id, sender_did, rev, text, sent_at, deleted) VALUES ($1, $2, $3, $4, $1, $5, $6)`,
        [id, convoId, A, TID.nextStr(), at, deleted],
      )
    }
    const first = await request(B, 'GET', 'getMessages', undefined, {
      convoId,
      limit: '2',
    })
    expect(first.status).toBe(200)
    expect(first.body.messages.map((m: { id: string }) => m.id)).toEqual([
      'm_c',
      'm_b',
    ])
    expect(typeof first.body.cursor).toBe('string')
    const second = await request(B, 'GET', 'getMessages', undefined, {
      convoId,
      limit: '2',
      cursor: first.body.cursor,
    })
    expect(second.status).toBe(200)
    expect(second.body.messages.map((m: { id: string }) => m.id)).toEqual([
      'm_a',
      'm_0',
    ])
    expect(second.body.cursor).toBeUndefined()
    const read = await request(B, 'POST', 'updateRead', {
      convoId,
      messageId: 'm_b',
    })
    expect(read.status).toBe(200)
    expect(read.body.convo.unreadCount).toBe(1)
    const other = await createConvo(B, C)
    expect(
      (
        await request(B, 'GET', 'getMessages', undefined, {
          convoId: other,
          cursor: first.body.cursor,
        })
      ).status,
    ).toBe(400)
  })

  it('pages filtered conversation membership with stable timestamp ties', async () => {
    for (const [id, members] of [
      ['direct-a', [A, B]],
      ['direct-b', [A, B]],
      ['direct-c', [A, C]],
      ['group', [A, B, C]],
      ['other', [B, C]],
    ] as const) {
      await pool.query(
        'INSERT INTO torah_appview.chat_convo (id, rev, updated_at) VALUES ($1, $2, $3)',
        [id, TID.nextStr(), '2026-01-01T00:00:00.000001Z'],
      )
      for (const did of members)
        await pool.query(
          'INSERT INTO torah_appview.chat_member (convo_id, did) VALUES ($1, $2)',
          [id, did],
        )
    }
    const first = await request(A, 'GET', 'listConvos', undefined, {
      kind: 'direct',
      limit: '2',
    })
    expect(first.status).toBe(200)
    expect(first.body.convos.map((c: { id: string }) => c.id)).toEqual([
      'direct-c',
      'direct-b',
    ])
    const second = await request(A, 'GET', 'listConvos', undefined, {
      kind: 'direct',
      limit: '2',
      cursor: first.body.cursor,
    })
    expect(second.status).toBe(200)
    expect(second.body.convos.map((c: { id: string }) => c.id)).toEqual([
      'direct-a',
    ])
    expect(second.body.cursor).toBeUndefined()
    expect(
      (
        await request(A, 'GET', 'listConvos', undefined, {
          kind: 'group',
          cursor: first.body.cursor,
        })
      ).status,
    ).toBe(400)
    expect(
      (await request(A, 'GET', 'listConvos', undefined, { status: 'request' }))
        .body,
    ).toEqual({ convos: [] })
  })

  test.each(['0', '101', '-1', '1.5', 'text'])(
    'rejects out-of-contract page limit %s',
    async (limit) => {
      const convoId = await createConvo()
      expect(
        (await request(A, 'GET', 'getMessages', undefined, { convoId, limit }))
          .status,
      ).toBe(400)
      expect(
        (await request(A, 'GET', 'listConvos', undefined, { limit })).status,
      ).toBe(400)
    },
  )

  it('paginates unread membership before the limit and honors the legacy unlocked state', async () => {
    const ids = [await createConvo(A, B), await createConvo(A, C)]
    for (const [index, sender] of [B, C].entries()) {
      expect(
        (
          await request(sender, 'POST', 'sendMessage', {
            convoId: ids[index],
            message: { text: 'incoming fixture' },
          })
        ).status,
      ).toBe(200)
    }
    const query = { readState: 'unread', lockStatus: 'unlocked', limit: '1' }
    const first = await request(A, 'GET', 'listConvos', undefined, query)
    expect(first.status).toBe(200)
    expect(first.body.convos).toHaveLength(1)
    expect(typeof first.body.cursor).toBe('string')
    const readId = first.body.convos[0].id
    expect(
      (await request(A, 'POST', 'updateRead', { convoId: readId })).status,
    ).toBe(200)
    const second = await request(A, 'GET', 'listConvos', undefined, {
      ...query,
      cursor: first.body.cursor,
    })
    expect(second.status).toBe(200)
    expect(second.body.convos.map((c: { id: string }) => c.id)).toEqual(
      ids.filter((id) => id !== readId),
    )
    expect(second.body.cursor).toBeUndefined()
    const unreadId = second.body.convos[0].id
    expect(
      (await request(A, 'POST', 'muteConvo', { convoId: unreadId })).status,
    ).toBe(200)
    expect(
      (await request(A, 'GET', 'listConvos', undefined, query)).body.convos[0]
        .id,
    ).toBe(unreadId)
    expect(
      (
        await request(A, 'GET', 'listConvos', undefined, {
          cursor: first.body.cursor,
        })
      ).status,
    ).toBe(400)
    for (const lockStatus of ['locked', 'locked-permanently']) {
      expect(
        (await request(A, 'GET', 'listConvos', undefined, { lockStatus })).body,
      ).toEqual({ convos: [] })
    }
  })
})

describe('member pages, private deletion and reactions', () => {
  it('pages 105 members once, validates the pinned output and scopes cursors to the caller and conversation', async () => {
    const convoId = await createConvo()
    const additional = Array.from(
      { length: 103 },
      (_, index) =>
        `did:plc:${'d'.repeat(22)}${String.fromCharCode(97 + Math.floor(index / 26))}${String.fromCharCode(97 + (index % 26))}`,
    )
    await pool.query(
      'INSERT INTO torah_appview.chat_member (convo_id, did) SELECT $1, unnest($2::text[])',
      [convoId, additional],
    )
    const members: string[] = []
    let cursor: string | undefined
    let firstCursor: string | undefined
    for (const count of [50, 50, 5]) {
      const result = await request(A, 'GET', 'getConvoMembers', undefined, {
        convoId,
        ...(cursor ? { cursor } : {}),
      })
      expect(result.status).toBe(200)
      lexicons.assertValidXrpcOutput(
        'chat.bsky.convo.getConvoMembers',
        result.body,
      )
      expect(result.body.members).toHaveLength(count)
      members.push(
        ...result.body.members.map((member: { did: string }) => member.did),
      )
      cursor = result.body.cursor
      firstCursor ??= cursor
    }
    expect(cursor).toBeUndefined()
    expect(members).toEqual([A, B, ...additional].sort())
    expect(new Set(members).size).toBe(105)
    expect(
      (
        await request(B, 'GET', 'getConvoMembers', undefined, {
          convoId,
          cursor: firstCursor!,
        })
      ).status,
    ).toBe(400)
    expect(
      (await request(C, 'GET', 'getConvoMembers', undefined, { convoId }))
        .status,
    ).toBe(403)
    const other = await createConvo(A, C)
    expect(
      (
        await request(A, 'GET', 'getConvoMembers', undefined, {
          convoId: other,
          cursor: firstCursor!,
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await request(A, 'GET', 'getConvoMembers', undefined, {
          convoId,
          limit: '101',
        })
      ).status,
    ).toBe(400)
  })

  it('marks only actual accepted memberships as read, including muted ones, with private idempotent events', async () => {
    const ab = await createConvo()
    const ac = await createConvo(A, C)
    await request(B, 'POST', 'sendMessage', {
      convoId: ab,
      message: { text: 'incoming B' },
    })
    await request(C, 'POST', 'sendMessage', {
      convoId: ac,
      message: { text: 'incoming C' },
    })
    await request(A, 'POST', 'muteConvo', { convoId: ac })
    const cursor = (await readLog(A)).cursor
    const peerCursor = (await readLog(B)).cursor
    expect(
      (await request(A, 'POST', 'updateAllRead', { status: 'request' })).body,
    ).toEqual({ updatedCount: 0 })
    const result = await request(A, 'POST', 'updateAllRead', {
      status: 'accepted',
    })
    expect(result.status).toBe(200)
    expect(result.body).toEqual({ updatedCount: 2 })
    lexicons.assertValidXrpcOutput('chat.bsky.convo.updateAllRead', result.body)
    const log = await readLog(A, cursor)
    expect(log.logs).toHaveLength(2)
    expect(
      log.logs.every(
        (event: { $type: string }) =>
          event.$type === 'chat.bsky.convo.defs#logReadConvo',
      ),
    ).toBe(true)
    expect((await readLog(B, peerCursor)).logs).toEqual([])
    expect(
      (await request(A, 'GET', 'getUnreadCounts')).body.unreadAcceptedConvos,
    ).toBe(0)
    expect((await request(A, 'POST', 'updateAllRead', {})).body).toEqual({
      updatedCount: 0,
    })
    expect((await readLog(A, log.cursor)).logs).toEqual([])
    expect(
      (await request(A, 'POST', 'updateAllRead', { status: 'invalid' })).status,
    ).toBe(400)
  })

  it('hides a message only for its actor across history, last message, unread and durable replay', async () => {
    const convoId = await createConvo()
    const prior = await send(convoId, 'prior visible fixture')
    await request(B, 'POST', 'updateRead', { convoId, messageId: prior.id })
    const cursor = (await readLog(B)).cursor
    const secret = await send(convoId, 'fixture hidden content')
    await pool.query(
      'UPDATE torah_appview.chat_message SET facets=$1, embed=$2 WHERE id=$3',
      [
        JSON.stringify([
          {
            index: { byteStart: 0, byteEnd: 7 },
            features: [
              {
                $type: 'app.bsky.richtext.facet#link',
                uri: 'https://fixture.invalid/hidden',
              },
            ],
          },
        ]),
        JSON.stringify({
          $type: 'app.bsky.embed.record#view',
          record: {
            $type: 'app.bsky.embed.record#viewNotFound',
            uri: `at://${A}/app.bsky.feed.post/${secret.rev}`,
            notFound: true,
          },
        }),
        secret.id,
      ],
    )
    expect(
      (
        await request(A, 'POST', 'addReaction', {
          convoId,
          messageId: secret.id,
          value: '👍',
        })
      ).status,
    ).toBe(200)
    const peerCursor = (await readLog(A)).cursor
    const deletion = await request(B, 'POST', 'deleteMessageForSelf', {
      convoId,
      messageId: secret.id,
    })
    expect(deletion.status).toBe(200)
    lexicons.assertValidXrpcOutput(
      'chat.bsky.convo.deleteMessageForSelf',
      deletion.body,
    )
    expect(deletion.body.$type).toBe('chat.bsky.convo.defs#deletedMessageView')
    const ownHistory = await request(B, 'GET', 'getMessages', undefined, {
      convoId,
    })
    expect(
      ownHistory.body.messages.map((message: { id: string }) => message.id),
    ).toEqual([prior.id])
    const ownConvo = await request(B, 'GET', 'getConvo', undefined, { convoId })
    expect(ownConvo.body.convo.lastMessage.id).toBe(prior.id)
    expect(ownConvo.body.convo.unreadCount).toBe(0)
    expect(
      (await request(B, 'GET', 'getUnreadCounts')).body.unreadAcceptedConvos,
    ).toBe(0)
    expect(
      (
        await request(B, 'GET', 'listConvos', undefined, {
          readState: 'unread',
        })
      ).body.convos,
    ).toEqual([])
    const replay = await readLog(B, cursor)
    expect(replay.logs.map((event: { $type: string }) => event.$type)).toEqual([
      'chat.bsky.convo.defs#logCreateMessage',
      'chat.bsky.convo.defs#logAddReaction',
      'chat.bsky.convo.defs#logDeleteMessage',
    ])
    lexicons.assertValidXrpcOutput('chat.bsky.convo.getLog', replay)
    for (const event of replay.logs) {
      expect(event.message.$type).toBe(
        'chat.bsky.convo.defs#deletedMessageView',
      )
      for (const field of ['text', 'facets', 'embed', 'reactions'])
        expect(event.message).not.toHaveProperty(field)
    }
    expect(replay.logs[1].reaction.value).toBe('👍')
    expect(
      JSON.stringify([ownHistory.body, ownConvo.body, replay]),
    ).not.toContain(secret.text)
    expect((await readLog(A, peerCursor)).logs).toEqual([])
    expect(
      (await request(A, 'GET', 'getConvo', undefined, { convoId })).body.convo
        .lastMessage.text,
    ).toBe(secret.text)
    expect(
      (await request(A, 'GET', 'getMessages', undefined, { convoId })).body
        .messages[0].text,
    ).toBe(secret.text)
    expect(
      (
        await pool.query(
          'SELECT text, deleted FROM torah_appview.chat_message WHERE id=$1',
          [secret.id],
        )
      ).rows,
    ).toEqual([{ text: secret.text, deleted: false }])
    expect(
      (
        await request(B, 'POST', 'deleteMessageForSelf', {
          convoId,
          messageId: secret.id,
        })
      ).body,
    ).toEqual(deletion.body)
    expect((await readLog(B, replay.cursor)).logs).toEqual([])
    expect(
      (
        await request(B, 'POST', 'addReaction', {
          convoId,
          messageId: secret.id,
          value: '👍',
        })
      ).body.error,
    ).toBe('ReactionMessageDeleted')
    expect(
      (
        await request(A, 'POST', 'addReaction', {
          convoId,
          messageId: secret.id,
          value: '🎉',
        })
      ).status,
    ).toBe(200)
    expect((await readLog(B, replay.cursor)).logs).toEqual([])
  })

  it('does not allow a nonmember or a different conversation to delete or react to a message', async () => {
    const convoId = await createConvo()
    const message = await send(convoId)
    const other = await createConvo(A, C)
    for (const method of [
      'deleteMessageForSelf',
      'addReaction',
      'removeReaction',
    ]) {
      const body = { convoId, messageId: message.id, value: '👍' }
      expect((await request(C, 'POST', method, body)).status).toBe(403)
      expect(
        (await request(A, 'POST', method, { ...body, convoId: other })).status,
      ).toBe(400)
    }
    expect(
      (
        await pool.query(
          'SELECT COUNT(*)::int AS count FROM torah_appview.chat_message_hidden',
        )
      ).rows[0].count,
    ).toBe(0)
    expect(
      (
        await pool.query(
          'SELECT COUNT(*)::int AS count FROM torah_appview.chat_reaction',
        )
      ).rows[0].count,
    ).toBe(0)
  })

  it('persists idempotent per-actor reactions, returns current views, and replays add/remove metadata', async () => {
    const convoId = await createConvo()
    const message = await send(convoId)
    const cursor = (await readLog(A)).cursor
    const body = { convoId, messageId: message.id, value: '👍' }
    const first = await request(A, 'POST', 'addReaction', body)
    expect(first.status).toBe(200)
    lexicons.assertValidXrpcOutput('chat.bsky.convo.addReaction', first.body)
    expect((await request(A, 'POST', 'addReaction', body)).body).toEqual(
      first.body,
    )
    expect((await readLog(A, cursor)).logs).toHaveLength(1)
    const peer = await request(B, 'POST', 'addReaction', body)
    expect(
      peer.body.message.reactions.map(
        (reaction: { sender: { did: string } }) => reaction.sender.did,
      ),
    ).toEqual([A, B])
    const removed = await request(A, 'POST', 'removeReaction', body)
    expect(removed.status).toBe(200)
    lexicons.assertValidXrpcOutput(
      'chat.bsky.convo.removeReaction',
      removed.body,
    )
    expect(removed.body.message.reactions).toEqual(
      peer.body.message.reactions.slice(1),
    )
    expect((await request(A, 'POST', 'removeReaction', body)).body).toEqual(
      removed.body,
    )
    const replay = await readLog(A, cursor)
    expect(replay.logs.map((event: { $type: string }) => event.$type)).toEqual([
      'chat.bsky.convo.defs#logAddReaction',
      'chat.bsky.convo.defs#logAddReaction',
      'chat.bsky.convo.defs#logRemoveReaction',
    ])
    expect(replay.logs[2].reaction).toEqual(first.body.message.reactions[0])
    expect(
      replay.logs.every(
        (event: { message: { reactions: unknown[] } }) =>
          JSON.stringify(event.message.reactions) ===
          JSON.stringify(removed.body.message.reactions),
      ),
    ).toBe(true)
    lexicons.assertValidXrpcOutput('chat.bsky.convo.getLog', replay)
    expect(
      (await request(B, 'GET', 'getMessages', undefined, { convoId })).body
        .messages[0].reactions,
    ).toEqual(removed.body.message.reactions)
    expect(
      (
        await pool.query(
          'SELECT rev, sent_at FROM torah_appview.chat_message WHERE id=$1',
          [message.id],
        )
      ).rows[0].rev,
    ).toBe(message.rev)
  })

  it('enforces five reactions per actor without rejecting an already-present reaction', async () => {
    const convoId = await createConvo()
    const message = await send(convoId)
    for (const value of ['👍', '❤️', '👨‍👩‍👧‍👦', '🇮🇱', '1️⃣']) {
      expect(
        (
          await request(A, 'POST', 'addReaction', {
            convoId,
            messageId: message.id,
            value,
          })
        ).status,
      ).toBe(200)
    }
    expect(
      (
        await request(A, 'POST', 'addReaction', {
          convoId,
          messageId: message.id,
          value: '👍',
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await request(A, 'POST', 'addReaction', {
          convoId,
          messageId: message.id,
          value: '🎉',
        })
      ).body.error,
    ).toBe('ReactionLimitReached')
    expect(
      (
        await request(B, 'POST', 'addReaction', {
          convoId,
          messageId: message.id,
          value: '🎉',
        })
      ).status,
    ).toBe(200)
    await request(A, 'POST', 'removeReaction', {
      convoId,
      messageId: message.id,
      value: '👍',
    })
    expect(
      (
        await request(A, 'POST', 'addReaction', {
          convoId,
          messageId: message.id,
          value: '🎉',
        })
      ).status,
    ).toBe(200)
  })

  test.each(['', 'a', '👍👍', 'A\u0301', '\u200d', 'x'.repeat(65)])(
    'rejects non-emoji or multi-grapheme value %j',
    async (value) => {
      const result = await request(A, 'POST', 'addReaction', {
        convoId: 'fixture',
        messageId: 'fixture',
        value,
      })
      expect(result.status).toBe(400)
      expect(result.body.error).toBe('ReactionInvalidValue')
    },
  )

  it('keeps legacy first-history and opaque continuation bounds stable after a later reaction', async () => {
    const convoId = await createConvo()
    const oldest = await send(convoId, 'oldest')
    const target = await send(convoId, 'reacted')
    const boundary = await send(convoId, 'boundary')
    expect(
      (
        await request(A, 'POST', 'addReaction', {
          convoId,
          messageId: target.id,
          value: '👍🏽',
        })
      ).status,
    ).toBe(200)
    const first = await request(B, 'GET', 'getMessages', undefined, {
      convoId,
      cursor: boundary.rev,
      limit: '1',
    })
    expect(first.status).toBe(200)
    expect(first.body.messages[0].id).toBe(target.id)
    expect(first.body.messages[0].rev).toBe(target.rev)
    expect(first.body.messages[0].reactions).toHaveLength(1)
    const second = await request(B, 'GET', 'getMessages', undefined, {
      convoId,
      cursor: first.body.cursor,
      limit: '1',
    })
    expect(second.body.messages[0].id).toBe(oldest.id)
    const event = (await readLog(B, boundary.rev)).logs[0]
    const fromReaction = await request(B, 'GET', 'getMessages', undefined, {
      convoId,
      cursor: event.rev,
    })
    expect(
      fromReaction.body.messages.map((item: { id: string }) => item.id),
    ).toEqual([boundary.id, target.id, oldest.id])
  })

  test.each(['addReaction', 'deleteMessageForSelf'])(
    '%s rolls back state and head if its delivery fails',
    async (method) => {
      const convoId = await createConvo()
      const message = await send(convoId, 'must remain visible')
      const head = (
        await pool.query('SELECT rev FROM torah_appview.chat_log_head')
      ).rows
      await pool.query(`
      CREATE FUNCTION torah_appview.reject_lifecycle_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture delivery failure'; END; $$;
      CREATE TRIGGER reject_lifecycle_delivery BEFORE INSERT ON torah_appview.chat_event_recipient
      FOR EACH ROW WHEN (NEW.did = '${B}') EXECUTE FUNCTION torah_appview.reject_lifecycle_delivery();
    `)
      expect(
        (
          await request(B, 'POST', method, {
            convoId,
            messageId: message.id,
            value: '👍',
          })
        ).status,
      ).toBe(500)
      expect(
        (await pool.query('SELECT rev FROM torah_appview.chat_log_head')).rows,
      ).toEqual(head)
      expect(
        (
          await pool.query(
            'SELECT COUNT(*)::int AS count FROM torah_appview.chat_reaction',
          )
        ).rows[0].count,
      ).toBe(0)
      expect(
        (
          await pool.query(
            'SELECT COUNT(*)::int AS count FROM torah_appview.chat_message_hidden',
          )
        ).rows[0].count,
      ).toBe(0)
      expect(
        (await request(B, 'GET', 'getMessages', undefined, { convoId })).body
          .messages[0].text,
      ).toBe(message.text)
    },
  )

  it('rolls back all read markers if any private read delivery fails', async () => {
    const ab = await createConvo()
    const ac = await createConvo(A, C)
    await request(B, 'POST', 'sendMessage', {
      convoId: ab,
      message: { text: 'B fixture' },
    })
    await request(C, 'POST', 'sendMessage', {
      convoId: ac,
      message: { text: 'C fixture' },
    })
    const head = (
      await pool.query('SELECT rev FROM torah_appview.chat_log_head')
    ).rows
    await pool.query(`
      CREATE FUNCTION torah_appview.reject_read_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture read failure'; END; $$;
      CREATE TRIGGER reject_read_delivery BEFORE INSERT ON torah_appview.chat_event_recipient
      FOR EACH ROW WHEN (NEW.did = '${A}') EXECUTE FUNCTION torah_appview.reject_read_delivery();
    `)
    expect((await request(A, 'POST', 'updateAllRead', {})).status).toBe(500)
    expect(
      (await pool.query('SELECT rev FROM torah_appview.chat_log_head')).rows,
    ).toEqual(head)
    expect(
      (
        await pool.query(
          'SELECT last_read_message_id FROM torah_appview.chat_member WHERE did=$1',
          [A],
        )
      ).rows,
    ).toEqual([{ last_read_message_id: null }, { last_read_message_id: null }])
  })

  it('retains existing incoming-message and block policy for reactions while allowing own removal', async () => {
    const convoId = await createConvo()
    const message = await send(convoId)
    const body = { convoId, messageId: message.id, value: '👍' }
    expect((await request(A, 'POST', 'addReaction', body)).status).toBe(200)
    await pool.query(
      'INSERT INTO torah_appview.actor_block (creator, "subjectDid") VALUES ($1, $2)',
      [B, A],
    )
    expect(
      (await request(A, 'POST', 'addReaction', { ...body, value: '🎉' }))
        .status,
    ).toBe(403)
    expect((await request(A, 'POST', 'removeReaction', body)).status).toBe(200)
    await pool.query('DELETE FROM torah_appview.actor_block')
    await pool.query('UPDATE torah_appview.record SET json=$1 WHERE uri=$2', [
      JSON.stringify({ allowIncoming: 'none' }),
      `at://${B}/chat.bsky.actor.declaration/self`,
    ])
    // Existing accepted pairs remain available; the new-chat preference still
    // prevents a different actor from creating a pair with this recipient.
    expect((await request(A, 'POST', 'addReaction', body)).status).toBe(200)
    expect(
      (
        await request(C, 'POST', 'getConvoForMembers', {
          members: [B],
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await request(A, 'POST', 'sendMessage', {
          convoId,
          message: { text: 'existing accepted pair' },
        })
      ).status,
    ).toBe(200)
  })

  it('upgrades the previous event schema without losing committed deliveries or messages', async () => {
    const convoId = await createConvo()
    const cursor = (await readLog(B)).cursor
    const message = await send(convoId, 'preserved across upgrade')
    await pool.query(`
      DROP TABLE torah_appview.chat_message_hidden, torah_appview.chat_reaction;
      ALTER TABLE torah_appview.chat_event DROP CONSTRAINT chat_event_reaction_check;
      ALTER TABLE torah_appview.chat_event DROP COLUMN reaction_value, DROP COLUMN reaction_did, DROP COLUMN reaction_created_at;
      ALTER TABLE torah_appview.chat_event DROP CONSTRAINT chat_event_kind_check;
      ALTER TABLE torah_appview.chat_event DROP CONSTRAINT chat_event_check;
      ALTER TABLE torah_appview.chat_event ADD CONSTRAINT chat_event_kind_check CHECK (kind IN ('logBeginConvo', 'logCreateMessage', 'logReadConvo', 'logMuteConvo', 'logUnmuteConvo', 'logLeaveConvo'));
      ALTER TABLE torah_appview.chat_event ADD CONSTRAINT chat_event_check CHECK ((kind IN ('logCreateMessage', 'logReadConvo')) = (message_id IS NOT NULL));
    `)
    await initChatTables(pool)
    const replay = await readLog(B, cursor)
    expect(replay.logs).toHaveLength(1)
    expect(replay.logs[0].message.text).toBe(message.text)
    expect(
      (
        await request(B, 'POST', 'addReaction', {
          convoId,
          messageId: message.id,
          value: '👍',
        })
      ).status,
    ).toBe(200)
    await initChatTables(pool)
    expect(
      (await request(B, 'GET', 'getMessages', undefined, { convoId })).body
        .messages[0].reactions,
    ).toHaveLength(1)
  })
})

describe('account deletion, export and notification preferences', () => {
  const getPreferences = 'chat.bsky.notification.getPreferences'
  const putPreferences = 'chat.bsky.notification.putPreferences'
  const deleteAccount = 'chat.bsky.actor.deleteAccount'
  const defaults = {
    chat: { include: 'all', push: true },
    chatRequest: { include: 'all', push: true },
  }

  async function download(did = A) {
    return fetch(new URL('/xrpc/chat.bsky.actor.exportAccountData', baseUrl), {
      headers: { 'x-fixture-actor': did },
    })
  }

  async function populateExport(convoId: string, count = 6000) {
    await pool.query(
      `INSERT INTO torah_appview.chat_message (id, convo_id, sender_did, rev, text, sent_at)
       SELECT 'export-' || lpad(n::text, 5, '0'), $1, $2, $3, repeat('א', 1000),
              TIMESTAMPTZ '2026-12-01T00:00:00Z' + n * INTERVAL '1 millisecond'
       FROM generate_series(1, $4::integer) n`,
      [convoId, A, TID.nextStr(), count],
    )
  }

  async function startExportFixture(exportPool: Pool) {
    const app = express()
    app.use(
      createChatRouter(
        {
          pool: {
            query: pool.query.bind(pool),
            connect: exportPool.connect.bind(exportPool),
          } as unknown as Parameters<typeof createChatRouter>[0]['pool'],
        },
        async () => A,
      ),
    )
    const exportServer = createServer(app)
    exportServer.listen(0, '127.0.0.1')
    await once(exportServer, 'listening')
    return {
      url: `http://127.0.0.1:${(exportServer.address() as AddressInfo).port}/xrpc/chat.bsky.actor.exportAccountData`,
      async [Symbol.asyncDispose]() {
        exportServer.closeAllConnections()
        await new Promise<void>((resolve, reject) =>
          exportServer.close((error) => (error ? reject(error) : resolve())),
        )
      },
    }
  }

  it('persists partial notification preferences for the verified actor without overwriting other settings', async () => {
    const original = await request(A, 'GET', getPreferences)
    expect(original.body.preferences).toEqual(defaults)
    lexicons.assertValidXrpcOutput(getPreferences, original.body)
    const first = await request(A, 'POST', putPreferences, {
      did: B,
      chat: { include: 'follows', push: false },
    })
    expect(first.status).toBe(200)
    lexicons.assertValidXrpcOutput(putPreferences, first.body)
    expect(first.body.preferences).toEqual({
      ...defaults,
      chat: { include: 'follows', push: false },
    })
    expect((await request(B, 'GET', getPreferences)).body.preferences).toEqual(
      defaults,
    )
    const [chat, chatRequest] = await Promise.all([
      request(A, 'POST', putPreferences, {
        chat: { include: 'all', push: false },
      }),
      request(A, 'POST', putPreferences, {
        chatRequest: { include: 'follows', push: false },
      }),
    ])
    expect(chat.status).toBe(200)
    expect(chatRequest.status).toBe(200)
    const saved = {
      chat: { include: 'all', push: false },
      chatRequest: { include: 'follows', push: false },
    }
    await initChatTables(pool)
    expect((await request(A, 'GET', getPreferences)).body.preferences).toEqual(
      saved,
    )
    expect(
      (await request(A, 'POST', putPreferences, {})).body.preferences,
    ).toEqual(saved)
    expect(
      (
        await pool.query(
          'SELECT did FROM torah_appview.chat_notification_preferences',
        )
      ).rows,
    ).toEqual([{ did: A }])
  })

  test.each([
    [],
    { chat: {} },
    { chat: { include: 'none', push: true } },
    { chat: { include: 'all', push: 'false' } },
    { chatRequest: { include: 'follows' } },
    { chatRequest: null },
  ])('rejects invalid preference input %j without a write', async (input) => {
    expect((await request(A, 'POST', putPreferences, input)).status).toBe(400)
    expect(
      (
        await pool.query(
          'SELECT did FROM torah_appview.chat_notification_preferences',
        )
      ).rows,
    ).toEqual([])
  })

  it('rolls back a failed preference write without changing previously committed values', async () => {
    await request(A, 'POST', putPreferences, {
      chat: { include: 'follows', push: false },
    })
    await pool.query(`
      CREATE FUNCTION torah_appview.reject_preference() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture preference failure'; END; $$;
      CREATE TRIGGER reject_preference BEFORE UPDATE ON torah_appview.chat_notification_preferences
      FOR EACH ROW EXECUTE FUNCTION torah_appview.reject_preference();
    `)
    expect(
      (
        await request(A, 'POST', putPreferences, {
          chat: { include: 'all', push: true },
        })
      ).status,
    ).toBe(500)
    expect(
      (await request(A, 'GET', getPreferences)).body.preferences.chat,
    ).toEqual({ include: 'follows', push: false })
  })

  it('deletes only the verified chat account, redacts authored content and disables every subsequent chat read or mutation', async () => {
    const ab = await createConvo()
    const ac = await createConvo(A, C)
    const authored = await send(ab, 'authored private fixture')
    const otherAuthored = await send(ac, 'authored other conversation')
    const peer = await request(B, 'POST', 'sendMessage', {
      convoId: ab,
      message: { text: 'peer keeps this fixture' },
    })
    const hidden = await request(B, 'POST', 'sendMessage', {
      convoId: ab,
      message: { text: 'previously hidden fixture' },
    })
    await pool.query(
      'UPDATE torah_appview.chat_message SET facets=$1, embed=$2 WHERE id=$3',
      [
        JSON.stringify([{ fixture: 'private facet' }]),
        JSON.stringify({ fixture: 'private embed' }),
        authored.id,
      ],
    )
    await request(A, 'POST', 'deleteMessageForSelf', {
      convoId: ab,
      messageId: hidden.body.id,
    })
    await request(A, 'POST', 'updateRead', {
      convoId: ab,
      messageId: peer.body.id,
    })
    await request(A, 'POST', 'muteConvo', { convoId: ab })
    await request(A, 'POST', putPreferences, {
      chat: { include: 'follows', push: false },
    })
    await request(B, 'POST', putPreferences, {
      chatRequest: { include: 'follows', push: false },
    })
    await request(A, 'POST', 'addReaction', {
      convoId: ab,
      messageId: peer.body.id,
      value: '👍',
    })
    await request(B, 'POST', 'addReaction', {
      convoId: ab,
      messageId: peer.body.id,
      value: '🎉',
    })
    const peerCursor = (await readLog(B)).cursor
    const result = await request(A, 'POST', deleteAccount, { did: B })
    expect(result).toEqual({ status: 200, body: {} })
    lexicons.assertValidXrpcOutput(deleteAccount, result.body)
    expect(
      (await pool.query('SELECT did FROM torah_appview.chat_deleted_account'))
        .rows,
    ).toEqual([{ did: A }])
    expect(
      (
        await pool.query(
          'SELECT id, text, facets, embed, deleted FROM torah_appview.chat_message WHERE sender_did=$1 ORDER BY id',
          [A],
        )
      ).rows,
    ).toEqual(
      [authored, otherAuthored]
        .sort((x, y) => x.id.localeCompare(y.id))
        .map((message) => ({
          id: message.id,
          text: '',
          facets: null,
          embed: null,
          deleted: true,
        })),
    )
    const peerHistory = (
      await request(B, 'GET', 'getMessages', undefined, { convoId: ab })
    ).body.messages
    expect(
      peerHistory.map((message: { text: string }) => message.text),
    ).toEqual(['previously hidden fixture', 'peer keeps this fixture'])
    expect(
      peerHistory[1].reactions.map(
        (reaction: { sender: { did: string } }) => reaction.sender.did,
      ),
    ).toEqual([B])
    const peerLog = await readLog(B, peerCursor)
    expect(peerLog.logs.map((event: { $type: string }) => event.$type)).toEqual(
      [
        'chat.bsky.convo.defs#logDeleteMessage',
        'chat.bsky.convo.defs#logRemoveReaction',
      ],
    )
    lexicons.assertValidXrpcOutput('chat.bsky.convo.getLog', peerLog)
    expect(JSON.stringify(peerLog)).not.toContain(authored.text)
    const fullReplay = await readLog(B, '2222222222222')
    expect(JSON.stringify(fullReplay)).not.toContain('private facet')
    expect(JSON.stringify(fullReplay)).not.toContain('private embed')
    expect(JSON.stringify(fullReplay)).not.toContain(authored.text)
    const peerView = (
      await request(B, 'GET', 'getConvo', undefined, { convoId: ab })
    ).body.convo
    expect(peerView.members).toHaveLength(2)
    expect(
      peerView.members.find((member: { did: string }) => member.did === A),
    ).toMatchObject({ chatDisabled: true, handle: 'handle.invalid' })
    expect(
      (
        await request(B, 'POST', 'sendMessage', {
          convoId: ab,
          message: { text: 'must be rejected' },
        })
      ).status,
    ).toBe(403)
    expect(
      (await request(C, 'POST', 'getConvoForMembers', { members: [A] })).status,
    ).toBe(403)
    for (const [method, nsid, body] of [
      ['GET', 'getLog', undefined],
      ['GET', 'listConvos', undefined],
      ['GET', getPreferences, undefined],
      ['POST', putPreferences, { chat: { include: 'all', push: true } }],
      ['POST', 'getConvoForMembers', { members: [B] }],
      ['POST', 'updateAllRead', {}],
    ] as const) {
      const denied = await request(A, method, nsid, body)
      expect(denied.status).toBe(403)
      expect(denied.body.error).toBe('AccountDeleted')
    }
    expect((await download()).status).toBe(403)
    expect(
      (await request(A, 'GET', 'chat.bsky.actor.getStatus')).body.chatDisabled,
    ).toBe(true)
    expect(
      (await request(B, 'GET', 'chat.bsky.actor.getStatus')).body.chatDisabled,
    ).toBe(false)
    for (const table of [
      'chat_event_recipient',
      'chat_message_hidden',
      'chat_notification_preferences',
    ])
      expect(
        (
          await pool.query(
            `SELECT did FROM torah_appview.${table} WHERE did=$1`,
            [A],
          )
        ).rows,
      ).toEqual([])
    expect(
      (
        await pool.query(
          'SELECT last_read_message_id, muted FROM torah_appview.chat_member WHERE did=$1',
          [A],
        )
      ).rows.every(
        (row) => row.last_read_message_id === null && row.muted === false,
      ),
    ).toBe(true)
    expect(
      (await request(B, 'GET', getPreferences)).body.preferences.chatRequest,
    ).toEqual({ include: 'follows', push: false })
    const head = (
      await pool.query('SELECT rev FROM torah_appview.chat_log_head')
    ).rows
    expect((await request(A, 'POST', deleteAccount)).status).toBe(200)
    expect(
      (await pool.query('SELECT rev FROM torah_appview.chat_log_head')).rows,
    ).toEqual(head)
    expect((await readLog(B, peerLog.cursor)).logs).toEqual([])
  })

  it('rolls back account erasure and all peer deliveries together when a delivery fails', async () => {
    const convoId = await createConvo()
    const message = await send(convoId, 'must survive failed deletion')
    await request(A, 'POST', putPreferences, {
      chat: { include: 'follows', push: false },
    })
    const cursor = (await readLog(B)).cursor
    const head = (
      await pool.query('SELECT rev FROM torah_appview.chat_log_head')
    ).rows
    await pool.query(`
      CREATE FUNCTION torah_appview.reject_account_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture deletion failure'; END; $$;
      CREATE TRIGGER reject_account_delete BEFORE INSERT ON torah_appview.chat_event_recipient
      FOR EACH ROW WHEN (NEW.did = '${B}') EXECUTE FUNCTION torah_appview.reject_account_delete();
    `)
    expect((await request(A, 'POST', deleteAccount)).status).toBe(500)
    expect(
      (await pool.query('SELECT did FROM torah_appview.chat_deleted_account'))
        .rows,
    ).toEqual([])
    expect(
      (await pool.query('SELECT rev FROM torah_appview.chat_log_head')).rows,
    ).toEqual(head)
    expect(
      (await request(A, 'GET', 'getMessages', undefined, { convoId })).body
        .messages[0].text,
    ).toBe(message.text)
    expect(
      (await request(A, 'GET', getPreferences)).body.preferences.chat.push,
    ).toBe(false)
    expect((await readLog(B, cursor)).logs).toEqual([])
    await pool.query(
      'DROP TRIGGER reject_account_delete ON torah_appview.chat_event_recipient',
    )
    expect((await request(A, 'POST', deleteAccount)).status).toBe(200)
  })

  it('does not resurrect preferences when deletion and a preference update are concurrent', async () => {
    const [deletion, update] = await Promise.all([
      request(A, 'POST', deleteAccount),
      request(A, 'POST', putPreferences, {
        chat: { include: 'follows', push: false },
      }),
    ])
    expect(deletion.status).toBe(200)
    expect([200, 403]).toContain(update.status)
    expect(
      (await pool.query('SELECT did FROM torah_appview.chat_deleted_account'))
        .rows,
    ).toEqual([{ did: A }])
    expect(
      (
        await pool.query(
          'SELECT did FROM torah_appview.chat_notification_preferences',
        )
      ).rows,
    ).toEqual([])
  })

  it('exports actual JSONL bytes containing only current caller-visible conversations, messages and preferences', async () => {
    const ab = await createConvo()
    const ac = await createConvo(A, C)
    const bc = await createConvo(B, C)
    await send(ab, 'own exported fixture')
    const hidden = await request(B, 'POST', 'sendMessage', {
      convoId: ab,
      message: { text: 'must not export hidden fixture' },
    })
    await request(A, 'POST', 'deleteMessageForSelf', {
      convoId: ab,
      messageId: hidden.body.id,
    })
    await request(C, 'POST', 'sendMessage', {
      convoId: ac,
      message: { text: 'must not export left conversation' },
    })
    await request(A, 'POST', 'leaveConvo', { convoId: ac })
    await request(B, 'POST', 'sendMessage', {
      convoId: bc,
      message: { text: 'must not export unrelated conversation' },
    })
    await request(A, 'POST', putPreferences, {
      chat: { include: 'follows', push: false },
    })
    await request(B, 'POST', 'muteConvo', { convoId: ab })
    const response = await download()
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe(
      'application/jsonl; charset=utf-8',
    )
    expect(response.headers.get('cache-control')).toBe('no-store')
    const text = await response.text()
    const records = text
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(text.endsWith('\n')).toBe(true)
    expect(records.map((record) => record.type)).toEqual([
      'metadata',
      'preferences',
      'conversation',
      'message',
      'complete',
    ])
    expect(records[0]).toMatchObject({ version: 1, did: A })
    expect(records[1].preferences.chat).toEqual({
      include: 'follows',
      push: false,
    })
    expect(records[2].convo).toMatchObject({ id: ab, muted: false })
    expect(records[3].message.text).toBe('own exported fixture')
    expect(records.at(-1).records).toBe(records.length - 1)
    expect(text).not.toContain('must not export')
    lexicons.assertValidXrpcOutput('chat.bsky.convo.getMessages', {
      messages: [records[3].message],
    })
  })

  it('streams bounded pages from one snapshot without holding the write head and releases the read transaction on cancellation', async () => {
    const convoId = await createConvo()
    const count = 6000
    await populateExport(convoId, count)
    const response = await download()
    expect(response.status).toBe(200)
    // Receiving headers means the export has established its read snapshot.
    const later = await request(B, 'POST', 'sendMessage', {
      convoId,
      message: { text: 'after export snapshot' },
    })
    expect(later.status).toBe(200)
    const records = (await response.text())
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line))
    const messages = records.filter((record) => record.type === 'message')
    expect(messages).toHaveLength(count)
    expect(new Set(messages.map((record) => record.message.id)).size).toBe(
      count,
    )
    expect(messages.some((record) => record.message.id === later.body.id)).toBe(
      false,
    )
    expect(records.at(-1)).toEqual({
      type: 'complete',
      records: records.length - 1,
    })
    const canceled = await download()
    expect(canceled.status).toBe(200)
    await canceled.body!.cancel()
    const deadline = Date.now() + 3000
    let open = 1
    while (Date.now() < deadline) {
      const result = await pool.query<{ count: number }>(
        "SELECT COUNT(*)::int AS count FROM pg_stat_activity WHERE application_name = 'torah-chat-events-tests' AND xact_start IS NOT NULL AND pid <> pg_backend_pid()",
      )
      open = result.rows[0].count
      if (!open) break
      await delay(20)
    }
    expect(open).toBe(0)
    expect(
      (
        await request(B, 'POST', 'sendMessage', {
          convoId,
          message: { text: 'after canceled export' },
        })
      ).status,
    ).toBe(200)
  }, 20_000)

  it('releases an export connection acquired after the HTTP client has disconnected', async () => {
    const exportPool = new Pool({
      connectionString,
      max: 1,
      application_name: 'torah-chat-queued-export-test',
    })
    const held = await exportPool.connect()
    let released = false
    const controller = new AbortController()
    try {
      await using fixture = await startExportFixture(exportPool)
      const pending = fetch(fixture.url, { signal: controller.signal })
      const deadline = Date.now() + 3000
      while (!exportPool.waitingCount && Date.now() < deadline) await delay(20)
      expect(exportPool.waitingCount).toBe(1)
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      held.release()
      released = true
      const releasedBy = Date.now() + 3000
      while (exportPool.idleCount !== 1 && Date.now() < releasedBy)
        await delay(20)
      expect(exportPool.idleCount).toBe(1)
      expect(exportPool.waitingCount).toBe(0)
      const idle = await pool.query(
        "SELECT state FROM pg_stat_activity WHERE application_name = 'torah-chat-queued-export-test'",
      )
      expect(idle.rows).toEqual([{ state: 'idle' }])
    } finally {
      controller.abort()
      if (!released) held.release()
      await exportPool.end()
    }
  }, 10_000)

  it('handles a PostgreSQL connection error during export backpressure without an unhandled client error', async () => {
    const convoId = await createConvo()
    await populateExport(convoId)
    const response = await download()
    expect(response.status).toBe(200)
    let exportPid: number | undefined
    const deadline = Date.now() + 3000
    while (!exportPid && Date.now() < deadline) {
      const active = await pool.query<{ pid: number }>(
        "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'torah-chat-events-tests' AND state = 'idle in transaction' AND pid <> pg_backend_pid()",
      )
      exportPid = active.rows[0]?.pid
      if (!exportPid) await delay(20)
    }
    expect(exportPid).toBeTypeOf('number')
    // Only the current isolated fixture's checked-out export connection is
    // terminated. This exercises pg's asynchronous error path while no query
    // is pending, as an idle-in-transaction timeout would.
    const killed = await pool.query(
      'SELECT pg_terminate_backend($1) AS stopped',
      [exportPid],
    )
    expect(killed.rows[0].stopped).toBe(true)
    await expect(response.text()).rejects.toThrow()
    expect((await request(A, 'GET', getPreferences)).status).toBe(200)
    expect(
      (
        await request(B, 'POST', 'sendMessage', {
          convoId,
          message: { text: 'after export connection error' },
        })
      ).status,
    ).toBe(200)
  }, 10_000)
})

describe('direct conversation request lifecycle', () => {
  async function states(convoId: string) {
    return (
      await pool.query(
        'SELECT did, status FROM torah_appview.chat_member WHERE convo_id = $1 ORDER BY did',
        [convoId],
      )
    ).rows
  }
  async function incoming(did: string, query: Record<string, string> = {}) {
    const result = await request(
      did,
      'GET',
      'listConvoRequests',
      undefined,
      query,
    )
    expect(result.status).toBe(200)
    lexicons.assertValidXrpcOutput(
      'chat.bsky.convo.listConvoRequests',
      result.body,
    )
    return result.body
  }
  async function counts(did: string) {
    const result = await request(did, 'GET', 'getUnreadCounts')
    expect(result.status).toBe(200)
    return result.body
  }

  it('creates no phantom request, accepts only the first sender, and privately accepts the recipient without marking messages read', async () => {
    const convoId = await createConvo(A, B, false)
    expect(await states(convoId)).toEqual([
      { did: A, status: 'request' },
      { did: B, status: 'request' },
    ])
    expect((await incoming(A)).requests).toEqual([])
    expect((await incoming(B)).requests).toEqual([])
    expect(
      (await request(A, 'GET', 'listConvos', undefined, { status: 'accepted' }))
        .body.convos,
    ).toEqual([])
    expect(await counts(B)).toEqual({
      unreadAcceptedConvos: 0,
      unreadRequestConvos: 0,
    })
    const cursor = (await readLog(B)).cursor
    const message = await send(convoId, 'first request message')
    expect(await states(convoId)).toEqual([
      { did: A, status: 'accepted' },
      { did: B, status: 'request' },
    ])
    expect(
      (await readLog(A, cursor)).logs.map(
        (event: { $type: string }) => event.$type,
      ),
    ).toEqual([
      'chat.bsky.convo.defs#logAcceptConvo',
      'chat.bsky.convo.defs#logCreateMessage',
    ])
    expect(
      (await readLog(B, cursor)).logs.map(
        (event: { $type: string }) => event.$type,
      ),
    ).toEqual(['chat.bsky.convo.defs#logCreateMessage'])
    const pending = await incoming(B)
    expect(pending.requests).toHaveLength(1)
    expect(pending.requests[0]).toMatchObject({
      id: convoId,
      status: 'request',
      lastMessage: { id: message.id },
    })
    expect(
      (await request(B, 'GET', 'listConvos', undefined, { status: 'accepted' }))
        .body.convos,
    ).toEqual([])
    expect(
      (
        await request(B, 'GET', 'listConvos', undefined, { status: 'request' })
      ).body.convos.map((convo: { id: string }) => convo.id),
    ).toEqual([convoId])
    expect(await counts(B)).toEqual({
      unreadAcceptedConvos: 0,
      unreadRequestConvos: 1,
    })
    const accepted = await request(B, 'POST', 'acceptConvo', { convoId })
    expect(accepted.status).toBe(200)
    expect(isValidTid(accepted.body.rev)).toBe(true)
    lexicons.assertValidXrpcOutput('chat.bsky.convo.acceptConvo', accepted.body)
    const after = await readLog(B, message.rev)
    lexicons.assertValidXrpcOutput('chat.bsky.convo.getLog', after)
    expect(after.logs).toEqual([
      {
        $type: 'chat.bsky.convo.defs#logAcceptConvo',
        convoId,
        rev: accepted.body.rev,
      },
    ])
    expect((await readLog(A, message.rev)).logs).toEqual([])
    expect((await incoming(B)).requests).toEqual([])
    expect(await counts(B)).toEqual({
      unreadAcceptedConvos: 1,
      unreadRequestConvos: 0,
    })
    const head = (
      await pool.query('SELECT rev FROM torah_appview.chat_log_head')
    ).rows
    expect(await request(B, 'POST', 'acceptConvo', { convoId })).toEqual({
      status: 200,
      body: {},
    })
    expect(
      (await pool.query('SELECT rev FROM torah_appview.chat_log_head')).rows,
    ).toEqual(head)
    const history = await request(B, 'GET', 'getMessages', undefined, {
      convoId,
      cursor: accepted.body.rev,
    })
    expect(history.status).toBe(200)
    expect(
      history.body.messages.map((item: { id: string }) => item.id),
    ).toEqual([message.id])
    expect(
      (
        await request(A, 'GET', 'getMessages', undefined, {
          convoId,
          cursor: accepted.body.rev,
        })
      ).status,
    ).toBe(400)
  })

  it('automatically accepts a pending recipient when they reply, with no public accept event', async () => {
    const convoId = await createConvo(A, B, false)
    const first = await send(convoId)
    const reply = await request(B, 'POST', 'sendMessage', {
      convoId,
      message: { text: 'reply accepts my request' },
    })
    expect(reply.status).toBe(200)
    expect(await states(convoId)).toEqual([
      { did: A, status: 'accepted' },
      { did: B, status: 'accepted' },
    ])
    expect(
      (await readLog(B, first.rev)).logs.map(
        (event: { $type: string }) => event.$type,
      ),
    ).toEqual([
      'chat.bsky.convo.defs#logAcceptConvo',
      'chat.bsky.convo.defs#logCreateMessage',
    ])
    expect(
      (await readLog(A, first.rev)).logs.map(
        (event: { $type: string }) => event.$type,
      ),
    ).toEqual(['chat.bsky.convo.defs#logCreateMessage'])
    expect((await incoming(B)).requests).toEqual([])
  })

  it('does not treat an empty pair as recipient consent or bypass changed incoming settings and blocks', async () => {
    const convoId = await createConvo(A, B, false)
    await pool.query(
      'UPDATE torah_appview.record SET json = $1 WHERE uri = $2',
      [
        JSON.stringify({ allowIncoming: 'none' }),
        `at://${B}/chat.bsky.actor.declaration/self`,
      ],
    )
    const availability = await request(
      A,
      'GET',
      'getConvoAvailability',
      undefined,
      { members: B },
    )
    expect(availability.status).toBe(200)
    expect(availability.body).toMatchObject({
      canChat: false,
      convo: { id: convoId },
    })
    expect(
      (await request(A, 'POST', 'getConvoForMembers', { members: [B] })).status,
    ).toBe(403)
    expect(
      (
        await request(A, 'POST', 'sendMessage', {
          convoId,
          message: { text: 'not consented' },
        })
      ).status,
    ).toBe(403)
    expect(await states(convoId)).toEqual([
      { did: A, status: 'request' },
      { did: B, status: 'request' },
    ])
    expect((await request(B, 'POST', 'acceptConvo', { convoId })).status).toBe(
      200,
    )
    expect(
      (
        await request(A, 'POST', 'sendMessage', {
          convoId,
          message: { text: 'after actual consent' },
        })
      ).status,
    ).toBe(200)
    await pool.query(
      'INSERT INTO torah_appview.actor_block (creator, "subjectDid") VALUES ($1, $2)',
      [B, A],
    )
    expect(
      (
        await request(A, 'POST', 'sendMessage', {
          convoId,
          message: { text: 'block still applies' },
        })
      ).status,
    ).toBe(403)
  })

  it('marks only the selected request or accepted inbox read without accepting pending requests', async () => {
    const pending = await createConvo(A, B, false)
    const accepted = await createConvo(C, B)
    await send(pending)
    expect(
      (
        await request(C, 'POST', 'sendMessage', {
          convoId: accepted,
          message: { text: 'accepted incoming' },
        })
      ).status,
    ).toBe(200)
    expect(await counts(B)).toEqual({
      unreadAcceptedConvos: 1,
      unreadRequestConvos: 1,
    })
    const cursor = (await readLog(B)).cursor
    expect(
      await request(B, 'POST', 'updateAllRead', { status: 'request' }),
    ).toEqual({ status: 200, body: { updatedCount: 1 } })
    expect(await counts(B)).toEqual({
      unreadAcceptedConvos: 1,
      unreadRequestConvos: 0,
    })
    expect((await states(pending)).find((row) => row.did === B)?.status).toBe(
      'request',
    )
    expect(
      (await readLog(B, cursor)).logs.map(
        (event: { $type: string; convoId: string }) => [
          event.$type,
          event.convoId,
        ],
      ),
    ).toEqual([['chat.bsky.convo.defs#logReadConvo', pending]])
    expect((await readLog(A, cursor)).logs).toEqual([])
    expect(
      (await request(B, 'POST', 'updateAllRead', { status: 'accepted' })).body,
    ).toEqual({ updatedCount: 1 })
    expect(
      (await request(B, 'POST', 'updateAllRead', { status: 'request' })).body,
    ).toEqual({ updatedCount: 0 })
    expect(await counts(B)).toEqual({
      unreadAcceptedConvos: 0,
      unreadRequestConvos: 0,
    })
    expect((await incoming(B)).requests).toHaveLength(1)
  })

  async function seedInboxes() {
    const rev = TID.nextStr()
    await pool.query(`INSERT INTO torah_appview.actor (did, handle)
      SELECT 'did:web:request-' || n || '.example.test', 'request-' || n || '.example.test' FROM generate_series(1, 210) n`)
    await pool.query(
      `INSERT INTO torah_appview.chat_convo (id, rev, updated_at)
      SELECT 'inbox-' || lpad(n::text, 3, '0'), $1, TIMESTAMPTZ '2026-12-01T00:00:00Z' + n * INTERVAL '1 microsecond' FROM generate_series(1, 210) n`,
      [rev],
    )
    await pool.query(
      `INSERT INTO torah_appview.chat_member (convo_id, did, status)
      SELECT 'inbox-' || lpad(n::text, 3, '0'), $1, CASE WHEN n <= 105 THEN 'request' ELSE 'accepted' END FROM generate_series(1, 210) n
      UNION ALL SELECT 'inbox-' || lpad(n::text, 3, '0'), 'did:web:request-' || n || '.example.test', 'accepted' FROM generate_series(1, 210) n`,
      [A],
    )
    await pool.query(
      `INSERT INTO torah_appview.chat_message (id, convo_id, sender_did, rev, text)
      SELECT 'incoming-' || n, 'inbox-' || lpad(n::text, 3, '0'), 'did:web:request-' || n || '.example.test', $1, 'synthetic request page' FROM generate_series(1, 210) n`,
      [rev],
    )
  }

  it('bounds request pages, preserves ties, scopes cursors and independently caps both actual unread counts', async () => {
    await seedInboxes()
    expect(await counts(A)).toEqual({
      unreadAcceptedConvos: 100,
      unreadRequestConvos: 100,
    })
    const first = await incoming(A, { limit: '100' })
    const second = await incoming(A, { limit: '100', cursor: first.cursor })
    expect(first.requests).toHaveLength(100)
    expect(second.requests).toHaveLength(5)
    expect(second.cursor).toBeUndefined()
    const ids = [...first.requests, ...second.requests].map(
      (convo: { id: string }) => convo.id,
    )
    expect(new Set(ids).size).toBe(105)
    expect(ids).toEqual(
      Array.from(
        { length: 105 },
        (_, i) => `inbox-${String(105 - i).padStart(3, '0')}`,
      ),
    )
    expect(
      (
        await request(B, 'GET', 'listConvoRequests', undefined, {
          cursor: first.cursor,
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await request(A, 'GET', 'listConvos', undefined, {
          kind: 'direct',
          status: 'accepted',
          cursor: first.cursor,
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await request(A, 'GET', 'listConvoRequests', undefined, {
          limit: '101',
        })
      ).status,
    ).toBe(400)
  })

  it('continues legacy accepted cursors while isolating new status-scoped cursors', async () => {
    await seedInboxes()
    const first = await request(A, 'GET', 'listConvos', undefined, {
      kind: 'direct',
      status: 'accepted',
      limit: '2',
    })
    expect(first.status).toBe(200)
    const position = JSON.parse(
      Buffer.from(first.body.cursor, 'base64url').toString(),
    )
    position.scope = JSON.stringify(JSON.parse(position.scope).slice(0, -1))
    const legacy = Buffer.from(JSON.stringify(position)).toString('base64url')
    for (const status of ['accepted', undefined]) {
      const result = await request(A, 'GET', 'listConvos', undefined, {
        kind: 'direct',
        limit: '2',
        cursor: legacy,
        ...(status ? { status } : {}),
      })
      expect(result.status).toBe(200)
      expect(
        result.body.convos.map((convo: { id: string }) => convo.id),
      ).toEqual(['inbox-208', 'inbox-207'])
    }
    expect(
      (
        await request(A, 'GET', 'listConvos', undefined, {
          kind: 'direct',
          status: 'request',
          cursor: legacy,
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await request(A, 'GET', 'listConvos', undefined, {
          kind: 'direct',
          cursor: first.body.cursor,
        })
      ).status,
    ).toBe(400)
    expect(
      (
        await request(A, 'GET', 'listConvoRequests', undefined, {
          cursor: legacy,
        })
      ).status,
    ).toBe(400)
  })

  it('migrates existing memberships as accepted without losing events, and initializes later pairs as pending', async () => {
    const convoId = await createConvo()
    const cursor = (await readLog(B)).cursor
    const message = await send(convoId, 'legacy accepted data')
    await pool.query(`ALTER TABLE torah_appview.chat_member DROP COLUMN status;
      ALTER TABLE torah_appview.chat_event DROP CONSTRAINT chat_event_kind_check;
      ALTER TABLE torah_appview.chat_event ADD CONSTRAINT chat_event_kind_check CHECK (kind IN (
        'logBeginConvo', 'logCreateMessage', 'logReadConvo', 'logMuteConvo', 'logUnmuteConvo',
        'logLeaveConvo', 'logDeleteMessage', 'logAddReaction', 'logRemoveReaction'));`)
    await initChatTables(pool)
    await initChatTables(pool)
    expect(await states(convoId)).toEqual([
      { did: A, status: 'accepted' },
      { did: B, status: 'accepted' },
    ])
    expect((await readLog(B, cursor)).logs[0].message.id).toBe(message.id)
    const pending = await createConvo(A, C, false)
    expect(
      (await states(pending)).every((row) => row.status === 'request'),
    ).toBe(true)
    expect(
      (await request(C, 'POST', 'acceptConvo', { convoId: pending })).status,
    ).toBe(200)
  })

  it('rolls back all auto-accepts, messages and revisions when a later batch delivery fails', async () => {
    const ab = await createConvo(A, B, false)
    const ac = await createConvo(A, C, false)
    const head = (
      await pool.query('SELECT rev FROM torah_appview.chat_log_head')
    ).rows
    const cursor = (await readLog(A)).cursor
    await pool.query(`CREATE FUNCTION torah_appview.reject_request_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'request fixture delivery failure'; END; $$;
      CREATE TRIGGER reject_request_delivery BEFORE INSERT ON torah_appview.chat_event_recipient
      FOR EACH ROW WHEN (NEW.did = '${C}') EXECUTE FUNCTION torah_appview.reject_request_delivery();`)
    const result = await request(A, 'POST', 'sendMessageBatch', {
      items: [
        { convoId: ab, message: { text: 'first pending batch' } },
        { convoId: ac, message: { text: 'second pending batch' } },
      ],
    })
    expect(result.status).toBe(500)
    expect((await states(ab)).every((row) => row.status === 'request')).toBe(
      true,
    )
    expect((await states(ac)).every((row) => row.status === 'request')).toBe(
      true,
    )
    expect(
      (await pool.query('SELECT id FROM torah_appview.chat_message')).rows,
    ).toEqual([])
    expect(
      (await pool.query('SELECT rev FROM torah_appview.chat_log_head')).rows,
    ).toEqual(head)
    expect((await readLog(A, cursor)).logs).toEqual([])
  })

  it('keeps a request pending after failed accept delivery and rejects a nonmember', async () => {
    const convoId = await createConvo(A, B, false)
    const message = await send(convoId)
    const head = (
      await pool.query('SELECT rev FROM torah_appview.chat_log_head')
    ).rows
    expect((await request(C, 'POST', 'acceptConvo', { convoId })).status).toBe(
      403,
    )
    await pool.query(`CREATE FUNCTION torah_appview.reject_accept_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'accept fixture delivery failure'; END; $$;
      CREATE TRIGGER reject_accept_delivery BEFORE INSERT ON torah_appview.chat_event_recipient
      FOR EACH ROW WHEN (NEW.did = '${B}') EXECUTE FUNCTION torah_appview.reject_accept_delivery();`)
    expect((await request(B, 'POST', 'acceptConvo', { convoId })).status).toBe(
      500,
    )
    expect((await states(convoId)).find((row) => row.did === B)?.status).toBe(
      'request',
    )
    expect(
      (await pool.query('SELECT rev FROM torah_appview.chat_log_head')).rows,
    ).toEqual(head)
    expect((await readLog(B, message.rev)).logs).toEqual([])
    await pool.query(
      'DROP TRIGGER reject_accept_delivery ON torah_appview.chat_event_recipient',
    )
    expect((await request(B, 'POST', 'acceptConvo', { convoId })).status).toBe(
      200,
    )
  })

  it('removes a rejected request and old deliveries, and applies incoming policy again before reinviting', async () => {
    const convoId = await createConvo(A, B, false)
    await send(convoId, 'declined request content')
    expect((await incoming(B)).requests).toHaveLength(1)
    const left = await request(B, 'POST', 'leaveConvo', { convoId })
    expect(left.status).toBe(200)
    expect((await incoming(B)).requests).toEqual([])
    expect(await counts(B)).toEqual({
      unreadAcceptedConvos: 0,
      unreadRequestConvos: 0,
    })
    expect((await readLog(B, '2222222222222')).logs).toEqual([
      {
        $type: 'chat.bsky.convo.defs#logLeaveConvo',
        convoId,
        rev: left.body.rev,
      },
    ])
    await pool.query(
      'UPDATE torah_appview.record SET json = $1 WHERE uri = $2',
      [
        JSON.stringify({ allowIncoming: 'none' }),
        `at://${B}/chat.bsky.actor.declaration/self`,
      ],
    )
    expect(
      (await request(A, 'POST', 'getConvoForMembers', { members: [B] })).status,
    ).toBe(403)
  })

  it('exports visible incoming request content with its pending membership', async () => {
    const convoId = await createConvo(A, B, false)
    const message = await send(convoId, 'request export fixture')
    const response = await fetch(
      new URL('/xrpc/chat.bsky.actor.exportAccountData', baseUrl),
      { headers: { 'x-fixture-actor': B } },
    )
    expect(response.status).toBe(200)
    const records = (await response.text())
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(
      records.find((record) => record.type === 'conversation').convo,
    ).toMatchObject({ id: convoId, status: 'request' })
    expect(records.find((record) => record.type === 'message').message.id).toBe(
      message.id,
    )
    expect(records.at(-1).type).toBe('complete')
  })
  it('exports an empty pending membership without creating a visible inbox request', async () => {
    const convoId = await createConvo(A, B, false)
    expect((await request(B, 'POST', 'muteConvo', { convoId })).status).toBe(
      200,
    )
    expect((await incoming(B)).requests).toEqual([])
    const response = await fetch(
      new URL('/xrpc/chat.bsky.actor.exportAccountData', baseUrl),
      { headers: { 'x-fixture-actor': B } },
    )
    expect(response.status).toBe(200)
    const records = (await response.text())
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(records.map((record) => record.type)).toEqual([
      'metadata',
      'preferences',
      'conversation',
      'complete',
    ])
    expect(records[2].convo).toMatchObject({
      id: convoId,
      status: 'request',
      muted: true,
    })
    expect(records[2].convo.lastMessage).toBeUndefined()
    expect((await incoming(B)).requests).toEqual([])
    expect(
      (await request(B, 'GET', 'listConvos', undefined, { status: 'accepted' }))
        .body.convos,
    ).toEqual([])
  })
})

describe('private same-conversation message replies', () => {
  async function reply(
    did: string,
    convoId: string,
    messageId: string,
    text = 'תשובה Hebrew reply',
  ) {
    const result = await request(did, 'POST', 'sendMessage', {
      convoId,
      message: { text, replyTo: { messageId } },
    })
    expect(result.status).toBe(200)
    lexicons.assertValidXrpcOutput('chat.bsky.convo.sendMessage', result.body)
    return result.body
  }

  it('persists only the reply reference and hydrates it across send, history, replay, last-message, reaction and export views', async () => {
    const convoId = await createConvo()
    const original = await send(convoId, 'מקור עברי English')
    await request(B, 'POST', 'addReaction', {
      convoId,
      messageId: original.id,
      value: '👍',
    })
    const response = await reply(B, convoId, original.id)
    expect(response.replyTo).toMatchObject({
      id: original.id,
      text: original.text,
      sender: { did: A },
      reactions: [{ value: '👍', sender: { did: B } }],
    })
    const stored = (
      await pool.query(
        'SELECT reply_to_message_id, text FROM torah_appview.chat_message WHERE id = $1',
        [response.id],
      )
    ).rows[0]
    expect(stored).toEqual({
      reply_to_message_id: original.id,
      text: response.text,
    })
    const history = await request(A, 'GET', 'getMessages', undefined, {
      convoId,
      limit: '1',
    })
    expect(history.body.messages[0].replyTo).toEqual(response.replyTo)
    const log = await readLog(A, original.rev)
    expect(
      log.logs.find(
        (event: { message?: { id: string } }) =>
          event.message?.id === response.id,
      ).message.replyTo,
    ).toEqual(response.replyTo)
    const convo = await request(A, 'GET', 'getConvo', undefined, { convoId })
    expect(convo.body.convo.lastMessage.replyTo).toEqual(response.replyTo)
    const reaction = await request(A, 'POST', 'addReaction', {
      convoId,
      messageId: response.id,
      value: '🎉',
    })
    expect(reaction.status).toBe(200)
    expect(reaction.body.message.replyTo).toEqual(response.replyTo)
    const exported = await fetch(
      new URL('/xrpc/chat.bsky.actor.exportAccountData', baseUrl),
      { headers: { 'x-fixture-actor': A } },
    )
    const records = (await exported.text())
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(
      records.find(
        (record) =>
          record.type === 'message' && record.message.id === response.id,
      ).message.replyTo,
    ).toEqual(response.replyTo)
  })

  it('hydrates exactly one level even when the target is itself a reply', async () => {
    const convoId = await createConvo()
    const original = await send(convoId, 'root message')
    const middle = await reply(B, convoId, original.id, 'middle reply')
    expect(middle.replyTo.id).toBe(original.id)
    const last = await reply(A, convoId, middle.id, 'last reply')
    expect(last.replyTo).toMatchObject({ id: middle.id, text: 'middle reply' })
    expect(last.replyTo).not.toHaveProperty('replyTo')
    const history = await request(B, 'GET', 'getMessages', undefined, {
      convoId,
    })
    const lastView = history.body.messages.find(
      (message: { id: string }) => message.id === last.id,
    )
    expect(lastView.replyTo.id).toBe(middle.id)
    expect(lastView.replyTo).not.toHaveProperty('replyTo')
    lexicons.assertValidXrpcOutput('chat.bsky.convo.getMessages', history.body)
  })

  it('tombstones an actor-hidden target across every nested read without changing the peer view', async () => {
    const convoId = await createConvo()
    const original = await send(convoId, 'only actor-hidden target body')
    const response = await reply(B, convoId, original.id, 'visible reply body')
    const cursor = (await readLog(B)).cursor
    const hidden = await request(B, 'POST', 'deleteMessageForSelf', {
      convoId,
      messageId: original.id,
    })
    expect(hidden.status).toBe(200)
    const ownHistory = await request(B, 'GET', 'getMessages', undefined, {
      convoId,
    })
    const nested = ownHistory.body.messages[0].replyTo
    expect(nested).toEqual(hidden.body)
    for (const field of ['text', 'facets', 'embed', 'reactions', 'replyTo'])
      expect(nested).not.toHaveProperty(field)
    const ownConvo = await request(B, 'GET', 'getConvo', undefined, { convoId })
    expect(ownConvo.body.convo.lastMessage.replyTo).toEqual(nested)
    const replay = await readLog(B, original.rev)
    expect(
      replay.logs.find(
        (event: { message?: { id: string } }) =>
          event.message?.id === response.id,
      ).message.replyTo,
    ).toEqual(nested)
    lexicons.assertValidXrpcOutput('chat.bsky.convo.getLog', replay)
    const changed = await request(B, 'POST', 'addReaction', {
      convoId,
      messageId: response.id,
      value: '👍',
    })
    expect(changed.body.message.replyTo).toEqual(nested)
    const exportResponse = await fetch(
      new URL('/xrpc/chat.bsky.actor.exportAccountData', baseUrl),
      { headers: { 'x-fixture-actor': B } },
    )
    expect(await exportResponse.text()).not.toContain(original.text)
    const peerHistory = await request(A, 'GET', 'getMessages', undefined, {
      convoId,
    })
    expect(
      peerHistory.body.messages.find(
        (message: { id: string }) => message.id === response.id,
      ).replyTo.text,
    ).toBe(original.text)
    const denied = await request(B, 'POST', 'sendMessage', {
      convoId,
      message: {
        text: 'cannot re-quote hidden target',
        replyTo: { messageId: original.id },
      },
    })
    expect(denied).toMatchObject({
      status: 400,
      body: { error: 'ReplyTargetNotFound' },
    })
    expect(
      (await readLog(B, cursor)).logs.filter((event: { $type: string }) =>
        event.$type.endsWith('#logCreateMessage'),
      ),
    ).toEqual([])
  })

  it('retains only a tombstone when a globally deleted target is referenced', async () => {
    const convoId = await createConvo()
    const original = await send(convoId, 'globally removed target')
    const response = await reply(B, convoId, original.id)
    await pool.query(
      'UPDATE torah_appview.chat_message SET deleted = TRUE WHERE id = $1',
      [original.id],
    )
    for (const actor of [A, B]) {
      const history = await request(actor, 'GET', 'getMessages', undefined, {
        convoId,
      })
      const nested = history.body.messages.find(
        (message: { id: string }) => message.id === response.id,
      ).replyTo
      expect(nested).toMatchObject({
        $type: 'chat.bsky.convo.defs#deletedMessageView',
        id: original.id,
      })
      expect(JSON.stringify(history.body)).not.toContain(original.text)
      lexicons.assertValidXrpcOutput(
        'chat.bsky.convo.getMessages',
        history.body,
      )
    }
  })

  it('erases authored reply pointers on account deletion and tombstones targets inside surviving peer replies', async () => {
    const convoId = await createConvo()
    const original = await send(convoId, 'erased authored target')
    const peer = await reply(B, convoId, original.id, 'surviving peer reply')
    const ownReply = await reply(A, convoId, peer.id, 'erased authored reply')
    expect(
      (await request(A, 'POST', 'chat.bsky.actor.deleteAccount', {})).status,
    ).toBe(200)
    const authored = (
      await pool.query(
        'SELECT text, reply_to_message_id FROM torah_appview.chat_message WHERE id = $1',
        [ownReply.id],
      )
    ).rows[0]
    expect(authored).toEqual({ text: '', reply_to_message_id: null })
    const history = await request(B, 'GET', 'getMessages', undefined, {
      convoId,
    })
    expect(history.body.messages).toHaveLength(1)
    expect(history.body.messages[0]).toMatchObject({
      id: peer.id,
      text: peer.text,
      replyTo: {
        $type: 'chat.bsky.convo.defs#deletedMessageView',
        id: original.id,
      },
    })
    const replay = await readLog(B, original.rev)
    expect(JSON.stringify(replay)).not.toContain(original.text)
    expect(JSON.stringify(replay)).not.toContain(ownReply.text)
    lexicons.assertValidXrpcOutput('chat.bsky.convo.getLog', replay)
  })

  it('rejects missing and cross-conversation targets without accepting a request or writing an event', async () => {
    const ab = await createConvo()
    const original = await send(ab)
    const ac = await createConvo(A, C, false)
    const head = (
      await pool.query('SELECT rev FROM torah_appview.chat_log_head')
    ).rows
    for (const target of [original.id, 'missing-target']) {
      const result = await request(A, 'POST', 'sendMessage', {
        convoId: ac,
        message: { text: 'wrong target', replyTo: { messageId: target } },
      })
      expect(result).toMatchObject({
        status: 400,
        body: { error: 'ReplyTargetNotFound' },
      })
    }
    expect(
      (await pool.query('SELECT rev FROM torah_appview.chat_log_head')).rows,
    ).toEqual(head)
    expect(
      (
        await pool.query(
          'SELECT status FROM torah_appview.chat_member WHERE convo_id = $1',
          [ac],
        )
      ).rows.every((row) => row.status === 'request'),
    ).toBe(true)
    await expect(
      pool.query(
        'INSERT INTO torah_appview.chat_message (id, convo_id, sender_did, rev, text, reply_to_message_id) VALUES ($1, $2, $3, $4, $5, $6)',
        [
          'invalid-fixture-reference',
          ac,
          A,
          TID.nextStr(),
          'database scope guard',
          original.id,
        ],
      ),
    ).rejects.toThrow('chat_message_reply_same_convo')
  })

  test.each([null, {}, { messageId: 42 }, { messageId: '' }])(
    'rejects malformed reply reference %j with no message commit',
    async (replyTo) => {
      const convoId = await createConvo()
      const head = (
        await pool.query('SELECT rev FROM torah_appview.chat_log_head')
      ).rows
      const result = await request(A, 'POST', 'sendMessage', {
        convoId,
        message: { text: 'invalid reply', replyTo },
      })
      expect(result.status).toBe(400)
      expect(
        (await pool.query('SELECT id FROM torah_appview.chat_message')).rows,
      ).toEqual([])
      expect(
        (await pool.query('SELECT rev FROM torah_appview.chat_log_head')).rows,
      ).toEqual(head)
    },
  )

  it('uses the pinned message validator for text and facet limits before any message write', async () => {
    const convoId = await createConvo()
    for (const message of [
      { text: 'א'.repeat(1001) },
      {
        text: 'valid text',
        facets: [
          {
            index: { byteStart: -1, byteEnd: 1 },
            features: [
              {
                $type: 'app.bsky.richtext.facet#link',
                uri: 'https://example.test',
              },
            ],
          },
        ],
      },
    ]) {
      expect(
        (await request(A, 'POST', 'sendMessage', { convoId, message })).status,
      ).toBe(400)
    }
    expect(
      (await pool.query('SELECT id FROM torah_appview.chat_message')).rows,
    ).toEqual([])
  })

  it('rolls back an earlier reply and its request transition when a later batch target is invalid', async () => {
    const ab = await createConvo(A, B, false)
    const original = await send(ab)
    const cursor = (await readLog(B)).cursor
    const head = (
      await pool.query('SELECT rev FROM torah_appview.chat_log_head')
    ).rows
    const result = await request(B, 'POST', 'sendMessageBatch', {
      items: [
        {
          convoId: ab,
          message: {
            text: 'valid first reply',
            replyTo: { messageId: original.id },
          },
        },
        {
          convoId: ab,
          message: {
            text: 'invalid later reply',
            replyTo: { messageId: 'missing' },
          },
        },
      ],
    })
    expect(result.status).toBe(400)
    expect(
      (await pool.query('SELECT rev FROM torah_appview.chat_log_head')).rows,
    ).toEqual(head)
    expect(
      (
        await pool.query(
          'SELECT status FROM torah_appview.chat_member WHERE convo_id = $1 AND did = $2',
          [ab, B],
        )
      ).rows[0].status,
    ).toBe('request')
    expect((await readLog(B, cursor)).logs).toEqual([])
    expect(
      (
        await pool.query(
          'SELECT id FROM torah_appview.chat_message WHERE sender_did = $1',
          [B],
        )
      ).rows,
    ).toEqual([])
  })

  it('preserves existing data during migration and reads persisted replies from a separate process', async () => {
    const convoId = await createConvo()
    const original = await send(convoId, 'persistent reply target')
    await pool.query(
      'ALTER TABLE torah_appview.chat_message DROP COLUMN reply_to_message_id',
    )
    await initChatTables(pool)
    await initChatTables(pool)
    const response = await reply(B, convoId, original.id)
    const moduleUrl = new URL('../chat.ts', import.meta.url).href
    const script = `
      import pg from 'pg';
      import { getChatLog } from ${JSON.stringify(moduleUrl)};
      const pool = new pg.Pool({ connectionString: process.env.TORAH_CHAT_EVENTS_TEST_DATABASE_URL });
      try { console.log(JSON.stringify(await getChatLog(pool, ${JSON.stringify(A)}, ${JSON.stringify(original.rev)}))); }
      finally { await pool.end(); }
    `
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--experimental-strip-types', '--input-type=module', '--eval', script],
      {
        env: {
          ...process.env,
          TORAH_CHAT_EVENTS_TEST_DATABASE_URL: connectionString,
        },
        timeout: 15_000,
      },
    )
    const replay = JSON.parse(stdout)
    expect(replay.logs[0].message).toMatchObject({
      id: response.id,
      replyTo: { id: original.id, text: original.text },
    })
    lexicons.assertValidXrpcOutput('chat.bsky.convo.getLog', replay)
  }, 20_000)
})
