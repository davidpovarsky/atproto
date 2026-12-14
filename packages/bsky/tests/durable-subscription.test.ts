import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { describe, expect, test } from 'vitest'
import { Database, RepoSubscription } from '@atproto/bsky'
import { emptyDbFixture } from '@atproto/dev-infra/fixtures'
import type { LexMap } from '@atproto/lex-data'
import { WriteOpAction } from '@atproto/repo'
import {
  type Event as FirehoseEvent,
  Firehose,
  MemoryRunner,
} from '@atproto/sync'
import { DurableSource } from './_durable-source.test.js'

const method = 'com.atproto.sync.subscribeRepos'
const post = (text: string): LexMap => ({
  $type: 'app.bsky.feed.post',
  text,
  createdAt: new Date().toISOString(),
})
const writePost = (text: string) => ({
  collection: 'app.bsky.feed.post' as const,
  record: post(text),
})
const it = test
  .extend('dbUrl', { scope: 'file' }, emptyDbFixture)
  .extend('db', { scope: 'file' }, async ({ dbUrl }, { onCleanup }) => {
    const db = new Database({ url: dbUrl, poolSize: 4 })
    onCleanup(() => db.close())
    await db.migrateToLatestOrThrow()
    return db
  })
  .extend('source', async ({}, { onCleanup }) => {
    const source = await DurableSource.create()
    onCleanup(() => source[Symbol.asyncDispose]())
    return source
  })

function subscribe(db: Database, source: DurableSource, durableCursor = true) {
  return new RepoSubscription({
    db,
    service: source.url,
    idResolver: source.idResolver,
    durableCursor,
  })
}

async function caughtUp(sub: RepoSubscription, source: DurableSource) {
  await expect
    .poll(() => sub.failure ?? sub.getCursor(), { timeout: 5000 })
    .toBe(source.seq)
}

async function checkpoint(db: Database, source: DurableSource) {
  const row = await db.db
    .selectFrom('subscription')
    .where('service', '=', source.url)
    .where('method', '=', method)
    .select('state')
    .executeTakeFirstOrThrow()
  return JSON.parse(row.state).cursor as number
}

async function failureTrigger(
  db: Database,
  table: 'post' | 'profile_agg' | 'subscription',
  predicate: string,
) {
  await db.pool.query(
    `CREATE FUNCTION fixture_fail_ingestion() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF ${predicate} THEN RAISE EXCEPTION 'owned fixture ingestion failure'; END IF; RETURN NEW; END $$`,
  )
  await db.pool.query(
    `CREATE TRIGGER fixture_fail_ingestion BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION fixture_fail_ingestion()`,
  )
  return async () => {
    await db.pool.query(
      `DROP TRIGGER IF EXISTS fixture_fail_ingestion ON ${table}`,
    )
    await db.pool.query('DROP FUNCTION IF EXISTS fixture_fail_ingestion()')
  }
}

describe('durable repository subscription', () => {
  it.for(['stop', 'destroy'] as const)(
    'cancels startup waiting for a pooled connection on %s',
    async (action, { db, dbUrl, source }) => {
      await using cleanup = new AsyncDisposableStack()
      const small = new Database({ url: dbUrl, poolSize: 1 })
      cleanup.defer(() => small.close())
      const sub = subscribe(small, source)
      cleanup.defer(async () => {
        if (!sub.destroyed) await sub.destroy()
      })
      const held = await small.pool.connect()
      let released = false
      cleanup.defer(() => {
        if (!released) held.release()
      })
      const starting = sub.start().then(
        () => undefined,
        (error: unknown) => error,
      )
      await expect.poll(() => small.pool.waitingCount).toBe(1)
      const stopping = action === 'stop' ? sub.stop() : sub.destroy()
      held.release()
      released = true
      await stopping
      const error = await starting
      if (action === 'destroy')
        expect(error).toMatchObject({ name: 'AbortError' })
      else expect(error).toBeUndefined()
      expect(sub.running).toBe(false)
      expect(small.pool.waitingCount).toBe(0)
      expect(small.pool.idleCount).toBe(small.pool.totalCount)
      await using replacement = subscribe(db, source)
      await replacement.start()
      expect(replacement.running).toBe(true)
    },
  )

  it('halts on loss of its checked-out checkpoint connection and reacquires on restart', async ({
    db,
    source,
  }) => {
    await using sub = subscribe(db, source)
    await sub.start()
    const locks = await db.pool.query(
      "SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND pid <> pg_backend_pid()",
    )
    expect(locks.rows).toHaveLength(1)
    await db.pool.query('SELECT pg_terminate_backend($1)', [locks.rows[0].pid])
    await expect.poll(() => Boolean(sub.failure)).toBe(true)
    expect(sub.running).toBe(false)
    expect(sub.getCursor()).toBe(0)
    await source.actor('connection-retry')
    await sub.restart()
    await caughtUp(sub, source)
    expect(await checkpoint(db, source)).toBe(3)
  })

  it.for([false, true])(
    'preserves authenticated strict-frame proof checks (incomplete: %s)',
    async (incomplete, { source }) => {
      const actor = await source.actor('authenticated')
      await source.write(
        actor,
        [writePost('signed one'), writePost('signed two')],
        incomplete
          ? (frame) => {
              ;(frame.ops as LexMap[])[1].cid = null
            }
          : undefined,
      )
      if (incomplete)
        await source.write(actor, [writePost('later signed frame')])
      const runner = new MemoryRunner({ startCursor: 0 })
      const accepted: FirehoseEvent[] = []
      let failure: unknown
      const firehose = new Firehose({
        service: source.url,
        idResolver: source.idResolver,
        runner,
        errorMode: 'halt',
        onError: (error) => {
          failure = error
        },
        handleEvent: (event) => {
          accepted.push(event)
        },
      })
      const running = firehose.start().catch((error) => {
        failure = error
      })
      try {
        if (incomplete) {
          await expect.poll(() => Boolean(failure)).toBe(true)
          expect(runner.getCursor()).toBe(3)
          expect(accepted.filter((event) => event.event === 'create')).toEqual(
            [],
          )
        } else {
          await expect.poll(() => failure ?? runner.getCursor()).toBe(4)
          expect(
            accepted.filter((event) => event.event === 'create'),
          ).toHaveLength(2)
        }
      } finally {
        await firehose.destroy()
        await running
        await runner.destroy()
      }
    },
  )

  it('resumes the saved cursor and catches up offline create/delete operations', async ({
    db,
    source,
  }) => {
    await using sub = subscribe(db, source)
    await sub.start()
    const actor = await source.actor('restart')
    const [first] = await source.write(actor, [writePost('first')])
    await caughtUp(sub, source)
    expect(await checkpoint(db, source)).toBe(4)
    await sub.stop()
    const [second] = await source.write(actor, [writePost('second')])
    await source.write(actor, [
      {
        action: WriteOpAction.Delete,
        collection: 'app.bsky.feed.post',
        rkey: first.uri.rkey,
      },
    ])
    await sub.start()
    await caughtUp(sub, source)
    expect(source.requestedCursors).toEqual([0, 4])
    expect(
      await db.db
        .selectFrom('post')
        .where('uri', '=', first.uri.toString())
        .selectAll()
        .execute(),
    ).toEqual([])
    expect(
      await db.db
        .selectFrom('post')
        .where('uri', '=', second.uri.toString())
        .select('text')
        .executeTakeFirstOrThrow(),
    ).toEqual({ text: 'second' })
    expect(
      (
        await db.db
          .selectFrom('profile_agg')
          .where('did', '=', actor.did)
          .select('postsCount')
          .executeTakeFirstOrThrow()
      ).postsCount,
    ).toBe(1)
  })

  it.for(['post', 'profile_agg', 'subscription'] as const)(
    'does not acknowledge failed %s work and retries without duplicating applied data',
    async (table, { db, source }) => {
      await using sub = subscribe(db, source)
      await sub.start()
      const actor = await source.actor(`failure-${table.replaceAll('_', '-')}`)
      await caughtUp(sub, source)
      let remove = await failureTrigger(db, table, 'TRUE')
      try {
        const [first] = await source.write(actor, [writePost('retry first')])
        const [later] = await source.write(actor, [writePost('must wait')])
        await expect.poll(() => Boolean(sub.failure)).toBe(true)
        expect(sub.running).toBe(false)
        expect(sub.getCursor()).toBe(3)
        expect(await checkpoint(db, source)).toBe(3)
        expect(
          await db.db
            .selectFrom('post')
            .where('uri', '=', later.uri.toString())
            .selectAll()
            .execute(),
        ).toEqual([])
        const applied = await db.db
          .selectFrom('post')
          .where('uri', '=', first.uri.toString())
          .selectAll()
          .execute()
        expect(applied).toHaveLength(table === 'subscription' ? 1 : 0)
        await remove()
        remove = async () => {}
        await sub.restart()
        await caughtUp(sub, source)
        expect(source.requestedCursors).toEqual([0, 3])
        const rows = await db.db
          .selectFrom('post')
          .where('creator', '=', actor.did)
          .select('uri')
          .execute()
        expect(new Set(rows.map((row) => row.uri)).size).toBe(2)
        expect(rows).toHaveLength(2)
        expect(
          (
            await db.db
              .selectFrom('profile_agg')
              .where('did', '=', actor.did)
              .select('postsCount')
              .executeTakeFirstOrThrow()
          ).postsCount,
        ).toBe(2)
      } finally {
        await remove()
      }
    },
  )

  it('acknowledges a multi-operation frame only after its final operation succeeds', async ({
    db,
    source,
  }) => {
    await using sub = subscribe(db, source)
    await sub.start()
    const actor = await source.actor('partial-frame')
    await caughtUp(sub, source)
    let remove = await failureTrigger(
      db,
      'post',
      "NEW.text = 'second operation fails'",
    )
    try {
      const refs = await source.write(actor, [
        writePost('first operation applied'),
        writePost('second operation fails'),
      ])
      const [later] = await source.write(actor, [writePost('later frame')])
      await expect.poll(() => Boolean(sub.failure)).toBe(true)
      expect(await checkpoint(db, source)).toBe(3)
      expect(
        (
          await db.db
            .selectFrom('post')
            .where('creator', '=', actor.did)
            .select('uri')
            .execute()
        ).map((row) => row.uri),
      ).toEqual([refs[0].uri.toString()])
      await remove()
      remove = async () => {}
      await sub.restart()
      await caughtUp(sub, source)
      expect(
        (
          await db.db
            .selectFrom('post')
            .where('creator', '=', actor.did)
            .select('uri')
            .execute()
        )
          .map((row) => row.uri)
          .sort(),
      ).toEqual(
        [...refs.map((ref) => ref.uri.toString()), later.uri.toString()].sort(),
      )
      expect(
        (
          await db.db
            .selectFrom('profile_agg')
            .where('did', '=', actor.did)
            .select('postsCount')
            .executeTakeFirstOrThrow()
        ).postsCount,
      ).toBe(3)
    } finally {
      await remove()
    }
  })

  it.for([
    'malformed',
    'missing-cid',
    'missing-block',
    'unknown-action',
    'too-big',
    'nonempty-sync',
    'outdated-cursor',
    'repeated-sequence',
  ] as const)(
    'halts before a %s frame can advance the checkpoint or accept later data',
    async (kind, { db, source }) => {
      await using sub = subscribe(db, source)
      await sub.start()
      const actor = await source.actor(`invalid-${kind}`)
      await caughtUp(sub, source)
      if (kind === 'malformed')
        source.emit('#identity', { did: 'invalid fixture DID' })
      else if (kind === 'outdated-cursor')
        source.emit('#info', { name: 'OutdatedCursor' })
      else if (kind === 'repeated-sequence')
        source.emit('#identity', { did: actor.did, seq: 2 })
      else if (kind === 'nonempty-sync') {
        await source.write(actor, [writePost('before unsupported snapshot')])
        await caughtUp(sub, source)
        await source.sync(actor)
      } else {
        await source.write(actor, [writePost('unaccepted body')], (frame) => {
          const ops = frame.ops as LexMap[]
          if (kind === 'missing-cid') ops[0].cid = null
          else if (kind === 'missing-block') frame.blocks = new Uint8Array()
          else if (kind === 'unknown-action')
            ops[0].action = 'unknown-fixture-action'
          else frame.tooBig = true
        })
      }
      const accepted = kind === 'nonempty-sync' ? 4 : 3
      const [later] = await source.write(actor, [writePost('after bad frame')])
      await expect.poll(() => Boolean(sub.failure)).toBe(true)
      expect(sub.getCursor()).toBe(accepted)
      expect(await checkpoint(db, source)).toBe(accepted)
      expect(
        await db.db
          .selectFrom('post')
          .where('uri', '=', later.uri.toString())
          .selectAll()
          .execute(),
      ).toEqual([])
    },
  )

  it('keeps all four derived-count processors in the accepted transaction', async ({
    db,
    source,
  }) => {
    await using sub = subscribe(db, source)
    await sub.start()
    const alice = await source.actor('counts-alice')
    const bob = await source.actor('counts-bob')
    const [root] = await source.write(alice, [writePost('root')])
    const subject = { uri: root.uri.toString(), cid: root.cid!.toString() }
    const createdAt = new Date().toISOString()
    const refs = await source.write(bob, [
      {
        collection: 'app.bsky.feed.post',
        record: { ...post('reply'), reply: { root: subject, parent: subject } },
      },
      {
        collection: 'app.bsky.feed.like',
        record: { $type: 'app.bsky.feed.like', subject, createdAt },
      },
      {
        collection: 'app.bsky.feed.repost',
        record: { $type: 'app.bsky.feed.repost', subject, createdAt },
      },
      {
        collection: 'app.bsky.graph.follow',
        record: {
          $type: 'app.bsky.graph.follow',
          subject: alice.did,
          createdAt,
        },
      },
    ])
    await caughtUp(sub, source)
    expect(
      await db.db
        .selectFrom('post_agg')
        .where('uri', '=', root.uri.toString())
        .select(['replyCount', 'likeCount', 'repostCount'])
        .executeTakeFirstOrThrow(),
    ).toEqual({ replyCount: 1, likeCount: 1, repostCount: 1 })
    expect(
      (
        await db.db
          .selectFrom('profile_agg')
          .where('did', '=', alice.did)
          .select('followersCount')
          .executeTakeFirstOrThrow()
      ).followersCount,
    ).toBe(1)
    await source.write(
      bob,
      refs.map((ref) => ({
        action: WriteOpAction.Delete,
        collection: ref.uri.collection,
        rkey: ref.uri.rkey,
      })),
    )
    await caughtUp(sub, source)
    expect(
      await db.db
        .selectFrom('post_agg')
        .where('uri', '=', root.uri.toString())
        .select(['replyCount', 'likeCount', 'repostCount'])
        .executeTakeFirstOrThrow(),
    ).toEqual({ replyCount: 0, likeCount: 0, repostCount: 0 })
    expect(
      await db.db
        .selectFrom('profile_agg')
        .where('did', '=', bob.did)
        .select(['postsCount', 'followsCount'])
        .executeTakeFirstOrThrow(),
    ).toEqual({ postsCount: 0, followsCount: 0 })
  })

  it('rejects a second local writer and releases the owned lease on stop', async ({
    db,
    source,
  }) => {
    await using first = subscribe(db, source)
    await using second = subscribe(db, source)
    await first.start()
    await expect(second.start()).rejects.toThrow('active writer')
    await first.stop()
    await second.start()
    const actor = await source.actor('lease')
    await caughtUp(second, source)
    expect(
      (
        await db.db
          .selectFrom('actor')
          .where('did', '=', actor.did)
          .select('did')
          .executeTakeFirstOrThrow()
      ).did,
    ).toBe(actor.did)
  })

  it.for([
    'invalid-json',
    '{"version":2,"cursor":1}',
    '{"version":1,"cursor":-1}',
    '{"version":1,"cursor":9007199254740992}',
  ])(
    'refuses an invalid stored state without resetting it: %s',
    async (state, { db, source }) => {
      await db.db
        .insertInto('subscription')
        .values({ service: source.url, method, state })
        .execute()
      await using sub = subscribe(db, source)
      await expect(sub.start()).rejects.toThrow()
      expect(
        (
          await db.db
            .selectFrom('subscription')
            .where('service', '=', source.url)
            .where('method', '=', method)
            .select('state')
            .executeTakeFirstOrThrow()
        ).state,
      ).toBe(state)
    },
  )

  it('leaves legacy default subscriptions on their existing nonpersistent behavior', async ({
    db,
    source,
  }) => {
    await using sub = subscribe(db, source, false)
    await sub.start()
    const actor = await source.actor('default')
    await source.write(actor, [writePost('legacy mode')])
    await caughtUp(sub, source)
    await sub.processAll()
    expect(
      await db.db
        .selectFrom('subscription')
        .where('service', '=', source.url)
        .selectAll()
        .execute(),
    ).toEqual([])
  })

  it('measures a bounded legacy/strict replay sample with actual SQL and counts', async ({
    db,
  }) => {
    const samples: Array<Record<string, number | string>> = []
    for (const durable of [false, true]) {
      await using source = await DurableSource.create()
      const actor = await source.actor(
        durable ? 'sample-strict' : 'sample-legacy',
      )
      for (let i = 0; i < 40; i++)
        await source.write(actor, [writePost(`sample ${i}`)])
      await using sub = subscribe(db, source, durable)
      const cpu = process.cpuUsage()
      const rssBefore = process.memoryUsage().rss
      const started = performance.now()
      await sub.start()
      await caughtUp(sub, source)
      await sub.processAll()
      const elapsedMs = performance.now() - started
      const used = process.cpuUsage(cpu)
      const rows = await db.db
        .selectFrom('post')
        .where('creator', '=', actor.did)
        .select('uri')
        .execute()
      expect(rows).toHaveLength(40)
      const count = (
        await db.db
          .selectFrom('profile_agg')
          .where('did', '=', actor.did)
          .select('postsCount')
          .executeTakeFirstOrThrow()
      ).postsCount
      if (durable) {
        expect(count).toBe(40)
        expect(await checkpoint(db, source)).toBe(source.seq)
      }
      samples.push({
        mode: durable ? 'durable-sequential' : 'legacy-default',
        frames: source.seq,
        posts: 40,
        elapsedMs: Math.round(elapsedMs),
        userCpuMs: used.user / 1000,
        systemCpuMs: used.system / 1000,
        rssBefore,
        rssAfter: process.memoryUsage().rss,
        postsCount: count,
      })
    }
    console.log('DURABLE_SUBSCRIPTION_SAMPLE', JSON.stringify(samples))
  }, 30_000)

  it('replays after a real process crash between applied data and checkpoint commit', async ({
    db,
    dbUrl,
    source,
  }) => {
    const actor = await source.actor('crash')
    const worker = fileURLToPath(
      new URL('./_durable-worker.ts', import.meta.url),
    )
    const children = new Set<ReturnType<typeof spawn>>()
    const launch = () => {
      const child = spawn(process.execPath, [worker], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        env: {
          NODE_ENV: 'test',
          FIXTURE_DB_URL: dbUrl,
          FIXTURE_SOURCE: source.url,
          FIXTURE_DOCUMENT: JSON.stringify(source.documents.get(actor.did)),
          FIXTURE_HANDLE: actor.handle,
        },
      })
      // Drain the owned child's diagnostics; never put its database URL in argv.
      child.stderr?.on('data', () => {})
      children.add(child)
      return child
    }
    let remove: undefined | (() => Promise<void>)
    try {
      const child = launch()
      await expect.poll(() => checkpoint(db, source), { timeout: 8000 }).toBe(3)
      await db.pool.query(
        "CREATE FUNCTION fixture_pause_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF (NEW.state::jsonb->>'cursor')::bigint > 3 THEN PERFORM pg_sleep(30); END IF; RETURN NEW; END $$",
      )
      await db.pool.query(
        'CREATE TRIGGER fixture_pause_checkpoint BEFORE UPDATE ON subscription FOR EACH ROW EXECUTE FUNCTION fixture_pause_checkpoint()',
      )
      remove = async () => {
        await db.pool.query(
          'DROP TRIGGER IF EXISTS fixture_pause_checkpoint ON subscription',
        )
        await db.pool.query(
          'DROP FUNCTION IF EXISTS fixture_pause_checkpoint()',
        )
      }
      const [ref] = await source.write(actor, [
        writePost('survives before checkpoint'),
      ])
      await expect
        .poll(
          async () =>
            (
              await db.db
                .selectFrom('post')
                .where('uri', '=', ref.uri.toString())
                .select('uri')
                .execute()
            ).length,
        )
        .toBe(1)
      await expect
        .poll(async () =>
          Number(
            (
              await db.pool.query(
                "SELECT count(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep'",
              )
            ).rows[0].count,
          ),
        )
        .toBe(1)
      const exit = once(child, 'exit')
      child.kill('SIGKILL')
      expect(await exit).toEqual([null, 'SIGKILL'])
      children.delete(child)
      expect(await checkpoint(db, source)).toBe(3)
      // Killing the owning backend releases the paused statement/lease; no arbitrary backend is touched.
      await db.pool.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep' AND query LIKE 'UPDATE subscription SET state = %'",
      )
      await remove()
      remove = undefined
      const replacement = launch()
      await expect.poll(() => checkpoint(db, source), { timeout: 8000 }).toBe(4)
      expect(source.requestedCursors).toEqual([0, 3])
      expect(
        await db.db
          .selectFrom('post')
          .where('uri', '=', ref.uri.toString())
          .selectAll()
          .execute(),
      ).toHaveLength(1)
      expect(
        (
          await db.db
            .selectFrom('profile_agg')
            .where('did', '=', actor.did)
            .select('postsCount')
            .executeTakeFirstOrThrow()
        ).postsCount,
      ).toBe(1)
      const exitReplacement = once(replacement, 'exit')
      replacement.kill('SIGTERM')
      expect(await exitReplacement).toEqual([0, null])
      children.delete(replacement)
    } finally {
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) {
          const exit = once(child, 'exit')
          child.kill('SIGKILL')
          await exit
        }
      }
      if (remove) {
        await db.pool.query(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'PgSleep' AND query LIKE 'UPDATE subscription SET state = %'",
        )
        await remove()
      }
    }
  }, 30_000)
})
