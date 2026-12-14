import type { IdResolver } from '@atproto/identity'
import {
  MST,
  MemoryBlockstore,
  WriteOpAction,
  def,
  getAndParseByDef,
} from '@atproto/repo'
import {
  type Event as FirehoseEvent,
  Firehose,
  MemoryRunner,
} from '@atproto/sync'
import { subLogger as log } from '../../logger.js'
import { BackgroundQueue } from './background.js'
import type { Database } from './db/index.js'
import { IndexingService } from './indexing/index.js'
import { SubscriptionCursor } from './subscription-cursor.js'

export class RepoSubscription {
  private readonly abortController = new AbortController()
  private current?: ReturnType<typeof createFirehose>
  readonly background: BackgroundQueue<Database>
  readonly indexingSvc: IndexingService
  private readonly service: string
  private readonly idResolver: IdResolver
  private readonly db: Database
  private readonly durableCursor: boolean
  private currentFailure?: Error
  private starting?: Promise<void>
  private startGeneration = 0

  constructor({
    service,
    db,
    idResolver,
    backgroundConcurrency = Number.POSITIVE_INFINITY,
    durableCursor = false,
  }: {
    service: string
    db: Database
    idResolver: IdResolver
    /**
     * How many of the indexer's background tasks (the count recounts queued
     * after each commit) run at once. Unlimited by default.
     */
    backgroundConcurrency?: number
    /** Persist only fully accepted frames; stop on failure until explicit restart. */
    durableCursor?: boolean
  }) {
    this.db = db
    this.durableCursor = durableCursor
    this.service = service
    this.idResolver = idResolver
    this.background = new BackgroundQueue(db, {
      // @TODO This has historically been using the default concurrency
      // (Infinity) but we may want to limit this in the future to avoid
      // overloading the database with indexing tasks.
      concurrency: backgroundConcurrency,
    })
    this.indexingSvc = new IndexingService(
      db,
      idResolver,
      this.background,
      durableCursor,
    )
  }

  get destroyed() {
    return this.abortController.signal.aborted
  }

  get running() {
    return this.current != null && !this.currentFailure
  }

  get failure() {
    return this.currentFailure
  }

  getCursor() {
    return this.current?.cursor?.cursor ?? this.current?.runner.getCursor()
  }

  async start() {
    this.abortController.signal.throwIfAborted()
    if (this.starting) return this.starting
    const pending = this.startCurrent(this.startGeneration)
    this.starting = pending
    try {
      await pending
    } finally {
      if (this.starting === pending) this.starting = undefined
    }
  }

  private async startCurrent(generation: number) {
    if (!this.current) {
      this.currentFailure = undefined
      const fail = (error: Error) => {
        this.currentFailure ??= error
        log.error({ err: error }, 'repository subscription requires recovery')
        void this.current?.firehose.destroy().catch(() => {})
      }
      const cursor = this.durableCursor
        ? await SubscriptionCursor.open(this.db, this.service, fail)
        : undefined
      try {
        this.abortController.signal.throwIfAborted()
        if (generation !== this.startGeneration) {
          await cursor?.close()
          return
        }
        this.current = createFirehose({
          idResolver: this.idResolver,
          service: this.service,
          indexingSvc: this.indexingSvc,
          cursor,
          onError: this.durableCursor ? fail : undefined,
        })
        const current = this.current
        current.completion = current.firehose.start().catch(fail)
      } catch (error) {
        await cursor?.close()
        throw error
      }
    }
  }

  async stop() {
    this.startGeneration++
    await this.starting?.catch(() => {})
    try {
      if (this.current) {
        const { firehose, runner, completion, cursor } = this.current
        this.current = undefined
        try {
          await firehose.destroy()
        } finally {
          try {
            await completion
            await runner.destroy()
          } finally {
            await cursor?.close()
          }
        }
      }
    } finally {
      await this.background.processAll()
    }
  }

  async restart() {
    await this.stop()
    await this.start()
  }

  async processAll() {
    await this.current?.runner.processAll()
    await this.background.processAll()
    if (this.currentFailure) throw this.currentFailure
  }

  async destroy() {
    this.abortController.abort()
    try {
      await this.stop()
    } finally {
      await this.background.destroy()
    }
  }

  async [Symbol.asyncDispose]() {
    await this.destroy()
  }
}

const createFirehose = (opts: {
  idResolver: IdResolver
  service: string
  indexingSvc: IndexingService
  cursor?: SubscriptionCursor
  onError?: (error: Error) => void
}) => {
  const { idResolver, service, indexingSvc, cursor } = opts
  const runner = new MemoryRunner({
    startCursor: cursor?.cursor ?? 0,
    concurrency: cursor ? 1 : undefined,
    setCursor: cursor ? (value) => cursor.save(value) : undefined,
  })
  const firehose = new Firehose({
    idResolver,
    runner,
    service,
    unauthenticatedHandles: true, // indexing service handles these
    unauthenticatedCommits: true, // @TODO there seems to be a very rare issue where the authenticator thinks a block is missing in deletion ops
    errorMode: cursor ? 'halt' : undefined,
    onError:
      opts.onError ?? ((err) => log.error({ err }, 'error in subscription')),
    handleEvent: async (evt: FirehoseEvent) => {
      if (evt.event === 'identity') {
        await indexingSvc.indexHandle(evt.did, evt.time, true)
      } else if (evt.event === 'account') {
        if (evt.active === false && evt.status === 'deleted') {
          await indexingSvc.deleteActor(evt.did)
        } else {
          await indexingSvc.updateActorStatus(evt.did, evt.active, evt.status)
        }
      } else if (evt.event === 'sync') {
        if (cursor) {
          const { obj: commit } = await getAndParseByDef(
            evt.blocks,
            evt.cid,
            def.commit,
          )
          const empty = await MST.create(new MemoryBlockstore())
          if (
            commit.did !== evt.did ||
            commit.rev !== evt.rev ||
            !commit.data.equals(await empty.getPointer())
          ) {
            throw new Error(
              'Nonempty or inconsistent repository sync requires snapshot recovery',
            )
          }
          const previous = await indexingSvc.db.db
            .selectFrom('actor_sync')
            .where('did', '=', evt.did)
            .select('repoRev')
            .executeTakeFirst()
          const indexed = await indexingSvc.db.db
            .selectFrom('record')
            .where('did', '=', evt.did)
            .select('uri')
            .limit(1)
            .executeTakeFirst()
          if (indexed && (!previous?.repoRev || previous.repoRev < evt.rev)) {
            throw new Error('Empty repository reset requires snapshot recovery')
          }
          await indexingSvc.indexHandle(evt.did, evt.time)
          await indexingSvc.setCommitLastSeen(evt.did, evt.cid, evt.rev)
          return
        }
        await Promise.all([
          indexingSvc.setCommitLastSeen(evt.did, evt.cid, evt.rev),
          indexingSvc.indexHandle(evt.did, evt.time),
        ])
      } else {
        const indexFn =
          evt.event === 'delete'
            ? indexingSvc.deleteRecord(evt.uri)
            : indexingSvc.indexRecord(
                evt.uri,
                evt.cid,
                evt.record,
                evt.event === 'create'
                  ? WriteOpAction.Create
                  : WriteOpAction.Update,
                evt.time,
              )
        if (cursor) {
          await indexFn
          await indexingSvc.indexHandle(evt.did, evt.time)
          await indexingSvc.setCommitLastSeen(evt.did, evt.commit, evt.rev)
          return
        }
        await Promise.all([
          indexFn,
          indexingSvc.setCommitLastSeen(evt.did, evt.commit, evt.rev),
          indexingSvc.indexHandle(evt.did, evt.time),
        ])
      }
    },
  })
  return { firehose, runner, cursor, completion: Promise.resolve() }
}
