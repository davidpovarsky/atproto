import type { PoolClient } from 'pg'
import type { Database } from './db/index.js'

const method = 'com.atproto.sync.subscribeRepos'

/** A single local writer's validated checkpoint, using the existing table. */
export class SubscriptionCursor {
  private closed = false
  private state: string
  private readonly onClientError: (error: Error) => void

  private constructor(
    private readonly client: PoolClient,
    private readonly service: string,
    private readonly lock: string,
    state: string,
    public cursor: number,
    onError: (error: Error) => void,
  ) {
    this.state = state
    this.onClientError = (cause) => {
      if (!this.closed) {
        onError(new Error('Repository checkpoint connection failed', { cause }))
      }
    }
    client.on('error', this.onClientError)
  }

  static async open(
    db: Database,
    service: string,
    onError: (error: Error) => void,
  ): Promise<SubscriptionCursor> {
    const lock = JSON.stringify([
      'appview.repo-subscription.v1',
      db.schema ?? 'public',
      service,
      method,
    ])
    const client = await db.pool.connect()
    // A temporary listener also covers acquisition/setup before ownership moves.
    const setupError = () => {}
    client.on('error', setupError)
    try {
      const result = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired',
        [lock],
      )
      if (!result.rows[0]?.acquired) {
        throw new Error('Repository subscription already has an active writer')
      }
      await client.query(
        'INSERT INTO subscription (service, method, state) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
        [service, method, JSON.stringify({ version: 1, cursor: 0 })],
      )
      const saved = await client.query<{ state: string }>(
        'SELECT state FROM subscription WHERE service = $1 AND method = $2',
        [service, method],
      )
      const state = saved.rows[0]?.state
      if (typeof state !== 'string')
        throw new Error('Missing repository checkpoint')
      const value: unknown = JSON.parse(state)
      if (
        !value ||
        typeof value !== 'object' ||
        !('version' in value) ||
        value.version !== 1 ||
        !('cursor' in value) ||
        typeof value.cursor !== 'number' ||
        !Number.isSafeInteger(value.cursor) ||
        value.cursor < 0
      ) {
        throw new Error('Invalid repository checkpoint; recovery is required')
      }
      return new SubscriptionCursor(
        client,
        service,
        lock,
        state,
        value.cursor,
        onError,
      )
    } catch (error) {
      // Closing the owned connection also releases any acquired session lock.
      client.release(true)
      throw error
    } finally {
      client.off('error', setupError)
    }
  }

  async save(cursor: number) {
    if (this.closed) throw new Error('Repository checkpoint is closed')
    if (!Number.isSafeInteger(cursor) || cursor <= this.cursor) {
      throw new Error('Repository stream sequence did not advance')
    }
    const state = JSON.stringify({ version: 1, cursor })
    const saved = await this.client.query(
      'UPDATE subscription SET state = $1 WHERE service = $2 AND method = $3 AND state = $4',
      [state, this.service, method, this.state],
    )
    if (saved.rowCount !== 1) {
      throw new Error('Repository checkpoint changed outside its writer')
    }
    this.state = state
    this.cursor = cursor
  }

  async close() {
    if (this.closed) return
    this.closed = true
    try {
      await this.client.query(
        'SELECT pg_advisory_unlock(hashtextextended($1, 0))',
        [this.lock],
      )
      this.client.release()
    } catch {
      this.client.release(true)
    } finally {
      this.client.off('error', this.onClientError)
    }
  }
}
