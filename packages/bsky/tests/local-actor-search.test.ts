import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createPromiseClient } from '@connectrpc/connect'
import { expressConnectMiddleware } from '@connectrpc/connect-express'
import { createConnectTransport } from '@connectrpc/connect-node'
import express from 'express'
import { describe, expect, test } from 'vitest'
import { Database } from '@atproto/bsky'
import { emptyDbFixture } from '@atproto/dev-infra/fixtures'
import searchRoutes from '../dist/data-plane/server/routes/search.js'
import { Service } from '../dist/proto/bsky_connect.js'

const A = 'did:web:alice.search-fixture.test'
const B = 'did:web:bob.search-fixture.test'
const C = 'did:web:carol.search-fixture.test'
const indexedAt = '2026-12-12T10:00:00.000Z'

const it = test
  .extend('dbUrl', { scope: 'file' }, emptyDbFixture)
  .extend('search', { scope: 'file' }, async ({ dbUrl }, { onCleanup }) => {
    await using stack = new AsyncDisposableStack()
    const db = new Database({ url: dbUrl, poolSize: 2 })
    stack.defer(() => db.close())
    await db.migrateToLatestOrThrow()
    const app = express()
    app.use(
      expressConnectMiddleware({
        routes: (router) => router.service(Service, searchRoutes(db)),
      }),
    )
    const server = stack.use(createServer(app))
    stack.defer(() => server.closeAllConnections())
    await once(server.listen(0, '127.0.0.1'), 'listening')
    const client = createPromiseClient(
      Service,
      createConnectTransport({
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        httpVersion: '1.1',
      }),
    )
    let sequence = 0
    const cleanup = stack.move()
    onCleanup(() => cleanup.disposeAsync())
    return {
      db,
      client,
      async actor(did: string, handle: string | null) {
        await db.pool.query(
          'INSERT INTO actor (did, handle, "indexedAt") VALUES ($1, $2, $3)',
          [did, handle, indexedAt],
        )
      },
      async profile(did: string, displayName: string | null, rkey = 'self') {
        const uri = `at://${did}/app.bsky.actor.profile/${rkey}`
        // @NOTE These opaque SQL fixture references test equality/availability;
        // real PDS ingestion and record CID validation are separate integration gates.
        const cid = `synthetic-profile-reference-${++sequence}`
        await db.pool.query(
          'INSERT INTO profile (uri, cid, creator, "displayName", "indexedAt", "createdAt") VALUES ($1, $2, $3, $4, $5, $5)',
          [uri, cid, did, displayName, indexedAt],
        )
        await db.pool.query(
          'INSERT INTO record (uri, cid, did, json, "indexedAt") VALUES ($1, $2, $3, $4, $5)',
          [uri, cid, did, JSON.stringify({ displayName }), indexedAt],
        )
        return { uri, cid }
      },
    }
  })

it.beforeEach(async ({ search }) => {
  await search.db.pool.query('TRUNCATE actor, profile, record CASCADE')
})

describe('local indexed actor search', () => {
  it.for(['v1', 'v2', 'typeahead'] as const)(
    '%s finds an indexed Hebrew display name through the real SQL/RPC path',
    async (method, { search }) => {
      await search.actor(A, 'alice.search-fixture.test')
      await search.profile(A, 'אביגיל — Search QA')
      const dids =
        method === 'v1'
          ? (await search.client.searchActors({ term: 'אביגיל', limit: 10 }))
              .dids
          : method === 'v2'
            ? (
                await search.client.searchActorsV2({
                  params: { query: 'אביגיל', limit: 10 },
                })
              ).actors.map((actor) => actor.did)
            : (
                await search.client.searchActorsTypeahead({
                  params: { query: 'אביגיל', limit: 10 },
                })
              ).actors.map((actor) => actor.did)
      expect(dids).toEqual([A])
    },
  )

  it.for([' @ALICE.SEARCH-FIXTURE.TEST ', 'rabbi moshe'])(
    'matches case-insensitive handles/names for %j',
    async (query, { search }) => {
      await search.actor(A, 'alice.search-fixture.test')
      await search.profile(A, 'Rabbi Moshe — רב משה')
      const result = await search.client.searchActorsV2({
        params: { query, limit: 10 },
      })
      expect(result.actors.map((actor) => actor.did)).toEqual([A])
    },
  )

  it('keeps stable bounded actor pages without duplicates from multiple matching profiles', async ({
    search,
  }) => {
    for (const did of [A, B, C]) {
      await search.actor(did, `${did.split(':').at(-1)}`)
      await search.profile(did, 'תורה — Torah')
    }
    await search.profile(A, 'תורה — another matching indexed row', 'alternate')
    const dids: string[] = []
    const cursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; page < 4; page++) {
      const result = await search.client.searchActorsV2({
        params: { query: 'תורה', limit: 1, cursor },
      })
      expect(result.actors.length).toBeLessThanOrEqual(1)
      dids.push(...result.actors.map((actor) => actor.did))
      cursor = result.pageInfo?.cursor
      if (!cursor) break
      expect(cursors.has(cursor)).toBe(false)
      cursors.add(cursor)
    }
    expect(dids).toEqual([C, B, A])
    expect(cursor).toBeFalsy()
    expect(new Set(dids).size).toBe(3)
  })

  it.for(['takedown', 'missing', 'stale-cid', 'wrong-owner'] as const)(
    'does not discover a name from an unavailable %s profile reference',
    async (state, { search }) => {
      await search.actor(A, 'alice.search-fixture.test')
      const profile = await search.profile(A, 'שם פרטי לבדיקה')
      if (state === 'takedown')
        await search.db.pool.query(
          'UPDATE record SET "takedownRef" = $1 WHERE uri = $2',
          ['fixture-action', profile.uri],
        )
      else if (state === 'missing')
        await search.db.pool.query('DELETE FROM record WHERE uri = $1', [
          profile.uri,
        ])
      else if (state === 'stale-cid')
        await search.db.pool.query(
          'UPDATE record SET cid = $1 WHERE uri = $2',
          ['changed-reference', profile.uri],
        )
      else
        await search.db.pool.query(
          'UPDATE record SET did = $1 WHERE uri = $2',
          [B, profile.uri],
        )
      const result = await search.client.searchActorsV2({
        params: { query: 'שם פרטי', limit: 10 },
      })
      expect(result.actors).toEqual([])
      const handle = await search.client.searchActorsV2({
        params: { query: 'alice.search-fixture.test', limit: 10 },
      })
      expect(handle.actors.map((actor) => actor.did)).toEqual([A])
    },
  )

  it('uses the current indexed name after a profile rename', async ({
    search,
  }) => {
    await search.actor(A, 'alice.search-fixture.test')
    const profile = await search.profile(A, 'שם ישן')
    await search.db.transaction(async (txn) => {
      await txn.db
        .updateTable('profile')
        .set({ displayName: 'שם חדש', cid: 'updated-reference' })
        .where('uri', '=', profile.uri)
        .execute()
      await txn.db
        .updateTable('record')
        .set({
          cid: 'updated-reference',
          json: JSON.stringify({ displayName: 'שם חדש' }),
        })
        .where('uri', '=', profile.uri)
        .execute()
    })
    expect(
      (
        await search.client.searchActorsV2({
          params: { query: 'שם ישן', limit: 10 },
        })
      ).actors,
    ).toEqual([])
    expect(
      (
        await search.client.searchActorsV2({
          params: { query: 'שם חדש', limit: 10 },
        })
      ).actors.map((actor) => actor.did),
    ).toEqual([A])
  })

  it('retains handle-only discovery when no profile is indexed', async ({
    search,
  }) => {
    await search.actor(A, 'alice.search-fixture.test')
    expect(
      (
        await search.client.searchActorsV2({
          params: { query: 'alice', limit: 10 },
        })
      ).actors.map((actor) => actor.did),
    ).toEqual([A])
  })
})
