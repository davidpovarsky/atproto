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
  const url = new URL(`/xrpc/chat.bsky.convo.${nsid}`, baseUrl)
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

async function createConvo(caller = A, recipient = B): Promise<string> {
  const result = await request(caller, 'POST', 'getConvoForMembers', {
    members: [recipient],
  })
  expect(result.status).toBe(200)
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
