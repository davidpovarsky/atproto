import { type Deferrable, createDeferrable, wait } from '@atproto/common'
import {
  type DidDocument,
  type IdResolver,
  parseToAtprotoDocument,
} from '@atproto/identity'
import type { Cid } from '@atproto/lex-data'
import {
  RepoVerificationError,
  cborToLexRecord,
  formatDataKey,
  parseDataKey,
  readCar,
  readCarWithRoot,
  verifyProofs,
} from '@atproto/repo'
import { AtUri } from '@atproto/syntax'
import { type HeadersInit, Subscription } from '@atproto/xrpc-server'
import type {
  AccountEvt,
  AccountStatus,
  CommitEvt,
  CommitMeta,
  Event,
  IdentityEvt,
  SyncEvt,
} from '../events.js'
import { com } from '../lexicons/index.js'
import type { EventRunner } from '../runner/index.js'
import { didAndSeqForEvt } from '../util.js'

export type FirehoseOptions = {
  idResolver: IdResolver

  handleEvent: (evt: Event) => void | Promise<void>
  onError: (err: Error) => void
  getCursor?: () => number | undefined | Promise<number | undefined>

  runner?: EventRunner // should only set getCursor *or* runner

  /**
   * Stop at the first unaccepted frame and await its runner before reading the
   * next one. A durable consumer must recreate its runner from its last saved
   * cursor before retrying. The default keeps the existing best-effort behavior.
   */
  errorMode?: 'continue' | 'halt'

  service?: string
  subscriptionReconnectDelay?: number
  /**
   * Ceiling of the exponential backoff's base for reconnects, in seconds. Each
   * delay is jittered by ±50% around its base.
   */
  maxReconnectSeconds?: number
  /** Heartbeat interval; omit to use the default. */
  heartbeatIntervalMs?: number
  /** Applied to the connection's upgrade request (Node.js only). */
  headers?: HeadersInit

  unauthenticatedCommits?: boolean
  unauthenticatedHandles?: boolean

  filterCollections?: string[]
  excludeIdentity?: boolean
  excludeAccount?: boolean
  excludeCommit?: boolean
  excludeSync?: boolean
}

export class Firehose {
  private sub: Subscription<com.atproto.sync.subscribeRepos.$Message>
  private abortController: AbortController
  private destoryDefer: Deferrable
  private haltError?: Error
  private matchCollection: ((col: string) => boolean) | null = null

  constructor(public opts: FirehoseOptions) {
    this.destoryDefer = createDeferrable()
    this.abortController = new AbortController()
    if (this.opts.getCursor && this.opts.runner) {
      throw new Error('Must set only `getCursor` or `runner`')
    }
    if (opts.filterCollections) {
      const exact = new Set<string>()
      const prefixes: string[] = []

      for (const pattern of opts.filterCollections) {
        if (pattern.endsWith('.*')) {
          prefixes.push(pattern.slice(0, -2))
        } else {
          exact.add(pattern)
        }
      }
      this.matchCollection = (col: string): boolean => {
        if (exact.has(col)) return true
        for (const prefix of prefixes) {
          if (col.startsWith(prefix)) return true
        }
        return false
      }
    }
    // Listed explicitly rather than spread: the old `ClientOptions &` shape let
    // arbitrary `ws` options through, which Subscription no longer accepts — a
    // spread would silently drop them.
    this.sub = new Subscription({
      service: opts.service ?? 'wss://bsky.network',
      method: com.atproto.sync.subscribeRepos.$lxm,
      maxReconnectSeconds: opts.maxReconnectSeconds,
      heartbeatIntervalMs: opts.heartbeatIntervalMs,
      headers: opts.headers,
      signal: this.abortController.signal,
      onReconnectError: (cause) => {
        if (this.opts.errorMode !== 'halt') return
        this.haltError = new FirehoseSubscriptionError(cause)
        this.opts.onError(this.haltError)
        this.abortController.abort()
      },
      getParams: async () => {
        let cursor: number | undefined
        if (this.opts.runner) {
          cursor = await this.opts.runner.getCursor()
        } else if (this.opts.getCursor) {
          cursor = await this.opts.getCursor()
        }
        return cursor === undefined ? undefined : { cursor }
      },
      validate: (value: unknown) => {
        const result = com.atproto.sync.subscribeRepos.$message.safeParse(value)
        if (result.success) {
          return result.value
        } else {
          const error = new FirehoseValidationError(result.reason, value)
          this.opts.onError(error)
          if (this.opts.errorMode === 'halt') throw error
        }
      },
    })
  }

  async start(): Promise<void> {
    try {
      for await (const evt of this.sub) {
        if (
          this.opts.errorMode === 'halt' &&
          com.atproto.sync.subscribeRepos.info.$isTypeOf(evt)
        ) {
          throw new Error(`Repository stream requires recovery: ${evt.name}`)
        }
        if (this.opts.runner) {
          const parsed = didAndSeqForEvt(evt)
          if (!parsed) {
            if (this.opts.errorMode === 'halt') {
              throw new Error('Unsupported repository frame requires recovery')
            }
            continue
          }
          if (
            this.opts.errorMode === 'halt' &&
            (!Number.isSafeInteger(parsed.seq) || parsed.seq < 0)
          ) {
            throw new Error('Invalid repository stream sequence')
          }
          if (this.opts.errorMode === 'halt') {
            const cursor = await this.opts.runner.getCursor()
            if (cursor !== undefined && parsed.seq <= cursor) {
              throw new Error('Repository stream sequence did not advance')
            }
          }
          const pending = this.opts.runner.trackEvent(
            parsed.did,
            parsed.seq,
            async () => {
              const parsed = await this.parseEvt(evt)
              for (const write of parsed) {
                try {
                  await this.opts.handleEvent(write)
                } catch (err) {
                  const error = new FirehoseHandlerError(err, write)
                  this.opts.onError(error)
                  if (this.opts.errorMode === 'halt') throw error
                }
              }
            },
          )
          if (this.opts.errorMode === 'halt') await pending
        } else {
          await this.processEvt(evt)
        }
      }
    } catch (err) {
      if ((err as any)?.name === 'AbortError') {
        this.destoryDefer.resolve()
        if (this.haltError) throw this.haltError
        return
      }
      if (this.opts.errorMode === 'halt') {
        const error =
          err instanceof FirehoseValidationError ||
          err instanceof FirehoseParseError ||
          err instanceof FirehoseHandlerError
            ? err
            : new FirehoseSubscriptionError(err)
        try {
          if (error !== err) this.opts.onError(error)
        } finally {
          this.abortController.abort()
          this.destoryDefer.resolve()
        }
        throw error
      }
      this.opts.onError(new FirehoseSubscriptionError(err))
      await wait(this.opts.subscriptionReconnectDelay ?? 3000)
      return this.start()
    }
    this.destoryDefer.resolve()
    if (this.haltError) throw this.haltError
  }

  private async parseEvt(
    evt: com.atproto.sync.subscribeRepos.$Message,
  ): Promise<Event[]> {
    try {
      if (com.atproto.sync.subscribeRepos.commit.$isTypeOf(evt)) {
        if (this.opts.excludeCommit) return []

        return this.opts.unauthenticatedCommits
          ? await parseCommitUnauthenticated(
              evt,
              this.matchCollection,
              this.opts.errorMode === 'halt',
            )
          : await parseCommitAuthenticated(
              this.opts.idResolver,
              evt,
              this.matchCollection,
              false,
              this.opts.errorMode === 'halt',
            )
      } else if (com.atproto.sync.subscribeRepos.account.$isTypeOf(evt)) {
        if (this.opts.excludeAccount) return []

        const parsed = parseAccount(evt)
        if (!parsed && this.opts.errorMode === 'halt') {
          throw new Error('Unsupported account state requires recovery')
        }
        return parsed ? [parsed] : []
      } else if (com.atproto.sync.subscribeRepos.identity.$isTypeOf(evt)) {
        if (this.opts.excludeIdentity) return []

        const parsed = await parseIdentity(
          this.opts.idResolver,
          evt,
          this.opts.unauthenticatedHandles,
        )
        return parsed ? [parsed] : []
      } else if (com.atproto.sync.subscribeRepos.sync.$isTypeOf(evt)) {
        if (this.opts.excludeSync) return []

        const parsed = await parseSync(evt)
        return parsed ? [parsed] : []
      } else {
        return []
      }
    } catch (err) {
      const error = new FirehoseParseError(err, evt)
      this.opts.onError(error)
      if (this.opts.errorMode === 'halt') throw error
      return []
    }
  }

  private async processEvt(evt: com.atproto.sync.subscribeRepos.$Message) {
    const parsed = await this.parseEvt(evt)
    for (const write of parsed) {
      try {
        await this.opts.handleEvent(write)
      } catch (err) {
        const error = new FirehoseHandlerError(err, write)
        this.opts.onError(error)
        if (this.opts.errorMode === 'halt') throw error
      }
    }
  }

  async destroy(): Promise<void> {
    this.abortController.abort()
    await this.destoryDefer.complete
  }
}

export const parseCommitAuthenticated = async (
  idResolver: IdResolver,
  evt: com.atproto.sync.subscribeRepos.Commit,
  matchCollection?: ((col: string) => boolean) | null,
  forceKeyRefresh = false,
  strict = false,
): Promise<CommitEvt[]> => {
  if (strict && evt.tooBig) throw new Error('Commit requires repository resync')
  const did = evt.repo
  const ops = maybeFilterOps(evt.ops, matchCollection)
  if (ops.length === 0) {
    return []
  }
  const claims = ops.map((op) => {
    const { collection, rkey } = parseDataKey(op.path)
    return {
      collection,
      rkey,
      cid: op.action === 'delete' ? null : op.cid,
    }
  })
  const key = await idResolver.did.resolveAtprotoKey(did, forceKeyRefresh)
  const verifiedCids: Record<string, Cid | null> = {}
  try {
    const results = await verifyProofs(evt.blocks, claims, did, key)
    results.verified.forEach((op) => {
      const path = formatDataKey(op.collection, op.rkey)
      verifiedCids[path] = op.cid
    })
  } catch (err) {
    if (err instanceof RepoVerificationError && !forceKeyRefresh) {
      return parseCommitAuthenticated(
        idResolver,
        evt,
        matchCollection,
        true,
        strict,
      )
    }
    throw err
  }
  const verifiedOps: com.atproto.sync.subscribeRepos.RepoOp[] = ops.filter(
    (op) => {
      const verifiedCid = verifiedCids[op.path]
      if (op.action === 'delete') {
        return verifiedCid === null
      } else {
        return (
          op.cid != null && verifiedCid != null && verifiedCid.equals(op.cid)
        )
      }
    },
  )
  if (strict && verifiedOps.length !== ops.length) {
    throw new Error('Commit does not prove every requested operation')
  }
  return formatCommitOps(evt, verifiedOps, {
    skipCidVerification: true, // already checked via verifyProofs()
    strict,
  })
}

export const parseCommitUnauthenticated = async (
  evt: com.atproto.sync.subscribeRepos.Commit,
  matchCollection?: ((col: string) => boolean) | null,
  strict = false,
): Promise<CommitEvt[]> => {
  if (strict && evt.tooBig) throw new Error('Commit requires repository resync')
  const ops = maybeFilterOps(evt.ops, matchCollection)
  return formatCommitOps(evt, ops, { skipCidVerification: false, strict })
}

const maybeFilterOps = (
  ops: com.atproto.sync.subscribeRepos.RepoOp[],
  matchCollection?: ((col: string) => boolean) | null,
): com.atproto.sync.subscribeRepos.RepoOp[] => {
  if (!matchCollection) return ops
  return ops.filter((op) => {
    const { collection } = parseDataKey(op.path)
    return matchCollection(collection)
  })
}

const formatCommitOps = async (
  evt: com.atproto.sync.subscribeRepos.Commit,
  ops: com.atproto.sync.subscribeRepos.RepoOp[],
  options?: { skipCidVerification: boolean; strict?: boolean },
) => {
  const car = await readCar(evt.blocks, options)

  const evts: CommitEvt[] = []

  for (const op of ops) {
    const uri = AtUri.make(evt.repo, op.path)

    const meta: CommitMeta = {
      seq: evt.seq,
      time: evt.time,
      commit: evt.commit,
      blocks: car.blocks,
      rev: evt.rev,
      uri,
      did: uri.did,
      collection: uri.collection,
      rkey: uri.rkey,
    }

    if (op.action === 'create' || op.action === 'update') {
      if (!op.cid) {
        if (options?.strict)
          throw new Error('Commit operation is missing its CID')
        continue
      }
      const recordBytes = car.blocks.get(op.cid)
      if (!recordBytes) {
        if (options?.strict)
          throw new Error('Commit operation is missing its record block')
        continue
      }
      const record = cborToLexRecord(recordBytes)
      evts.push({
        ...meta,
        event: op.action as 'create' | 'update',
        cid: op.cid,
        record,
      })
    }

    if (op.action === 'delete') {
      evts.push({
        ...meta,
        event: 'delete',
      })
    } else if (
      op.action !== 'create' &&
      op.action !== 'update' &&
      options?.strict
    ) {
      throw new Error('Commit operation has an unsupported action')
    }
  }

  return evts
}

export const parseSync = async (
  evt: com.atproto.sync.subscribeRepos.Sync,
): Promise<SyncEvt | null> => {
  const car = await readCarWithRoot(evt.blocks)

  return {
    event: 'sync',
    seq: evt.seq,
    time: evt.time,
    did: evt.did,
    cid: car.root,
    rev: evt.rev,
    blocks: car.blocks,
  }
}

export const parseIdentity = async (
  idResolver: IdResolver,
  evt: com.atproto.sync.subscribeRepos.Identity,
  unauthenticated = false,
): Promise<IdentityEvt | null> => {
  const res = await idResolver.did.resolve(evt.did)
  const handle =
    res && !unauthenticated
      ? await verifyHandle(idResolver, evt.did, res)
      : undefined

  return {
    event: 'identity',
    seq: evt.seq,
    time: evt.time,
    did: evt.did,
    handle,
    didDocument: res ?? undefined,
  }
}

const verifyHandle = async (
  idResolver: IdResolver,
  did: string,
  didDoc: DidDocument,
): Promise<string | undefined> => {
  const { handle } = parseToAtprotoDocument(didDoc)
  if (!handle) {
    return undefined
  }
  const res = await idResolver.handle.resolve(handle)
  return res === did ? handle : undefined
}

export const parseAccount = (
  evt: com.atproto.sync.subscribeRepos.Account,
): AccountEvt | undefined => {
  if (evt.status !== undefined && !isValidStatus(evt.status)) return
  return {
    event: 'account',
    seq: evt.seq,
    time: evt.time,
    did: evt.did,
    active: evt.active,
    status: evt.status,
  }
}

const validStatuses = new Set([
  'takendown',
  'suspended',
  'deleted',
  'deactivated',
] as const)
const isValidStatus = (str: string): str is AccountStatus => {
  return (validStatuses as Set<string>).has(str)
}

export class FirehoseValidationError extends Error {
  constructor(
    err: unknown,
    public value: unknown,
  ) {
    super('error in firehose event lexicon validation', { cause: err })
  }
}

export class FirehoseParseError extends Error {
  constructor(
    err: unknown,
    public event: com.atproto.sync.subscribeRepos.$Message,
  ) {
    super('error in parsing and authenticating firehose event', { cause: err })
  }
}

export class FirehoseSubscriptionError extends Error {
  constructor(err: unknown) {
    super('error on firehose subscription', { cause: err })
  }
}

export class FirehoseHandlerError extends Error {
  constructor(
    err: unknown,
    public event: Event,
  ) {
    super('error in firehose event handler', { cause: err })
  }
}
