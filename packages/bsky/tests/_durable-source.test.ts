import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { TID } from '@atproto/common'
import { type Keypair, Secp256k1Keypair, randomStr } from '@atproto/crypto'
import {
  type DidDocument,
  DidResolver,
  HandleResolver,
  IdResolver,
} from '@atproto/identity'
import type { Cid, LexMap } from '@atproto/lex-data'
import {
  BlockMap,
  MemoryBlockstore,
  type RecordWriteOp,
  Repo,
  WriteOpAction,
  blocksToCarFile,
  cidForRecord,
  formatDataKey,
} from '@atproto/repo'
import {
  AtUri,
  type DidString,
  type HandleString,
  ensureValidNsid,
} from '@atproto/syntax'
import {
  type Frame,
  MessageFrame,
  XrpcStreamServer,
} from '@atproto/xrpc-server'

export type FixtureActor = {
  did: DidString
  handle: HandleString
  key: Keypair
  repo: Repo
}

export type FixtureWrite = {
  action?: WriteOpAction
  collection: string
  rkey?: string
  record?: LexMap
}

/** Owned loopback protocol fixture with real signed repositories; not a PDS. */
export class DurableSource implements AsyncDisposable {
  readonly idResolver = new IdResolver()
  readonly requestedCursors: Array<number | undefined> = []
  readonly documents = new Map<string, DidDocument>()
  private readonly handles = new Map<string, DidString>()
  private readonly frames: Frame[] = []
  private readonly appended = new EventEmitter()
  private readonly path = `/owned-${randomStr(8, 'base32')}`

  private constructor(
    private cleanup: AsyncDisposableStack,
    private readonly port: number,
  ) {
    this.idResolver.did = new FixtureDidResolver(this.documents)
    this.idResolver.handle = new FixtureHandleResolver(this.handles)
  }

  static async create() {
    await using stack = new AsyncDisposableStack()
    const server = stack.use(
      createServer((_req, res) => res.writeHead(404).end()),
    )
    stack.defer(() => server.closeAllConnections())
    await once(server.listen(0, '127.0.0.1'), 'listening')
    const source = new DurableSource(
      stack,
      (server.address() as AddressInfo).port,
    )
    const stream = stack.use(
      new XrpcStreamServer({
        server,
        path: `${source.path}/xrpc/com.atproto.sync.subscribeRepos`,
        handler: async function* (req, signal) {
          const query = new URL(req.url ?? '/', source.url).searchParams.get(
            'cursor',
          )
          const cursor = query === null ? undefined : Number(query)
          source.requestedCursors.push(cursor)
          let next = cursor ?? source.frames.length
          while (!signal.aborted) {
            while (next < source.frames.length) yield source.frames[next++]
            if (!signal.aborted) {
              try {
                await once(source.appended, 'append', { signal })
              } catch (error) {
                if (!signal.aborted) throw error
              }
            }
          }
        },
      }),
    )
    stack.defer(() => {
      for (const client of stream.wss.clients) client.terminate()
    })
    source.cleanup = stack.move()
    return source
  }

  get url() {
    return `ws://127.0.0.1:${this.port}${this.path}`
  }
  get seq() {
    return this.frames.length
  }

  emit(type: string, body: LexMap) {
    this.frames.push(
      new MessageFrame(
        { seq: this.seq + 1, time: new Date().toISOString(), ...body },
        { type },
      ),
    )
    this.appended.emit('append')
  }

  async actor(name: string): Promise<FixtureActor> {
    const key = await Secp256k1Keypair.create()
    const did: DidString = `did:plc:${randomStr(15, 'base32')}`
    const handle = `${name}.test` as HandleString
    const document: DidDocument = {
      id: did,
      alsoKnownAs: [`at://${handle}`],
      verificationMethod: [
        {
          id: `${did}#atproto`,
          type: 'Multikey',
          controller: did,
          publicKeyMultibase: key.did().slice('did:key:'.length),
        },
      ],
      service: [
        {
          id: '#atproto_pds',
          type: 'AtprotoPersonalDataServer',
          serviceEndpoint: 'https://owned-fixture.invalid',
        },
      ],
    }
    this.documents.set(did, document)
    this.handles.set(handle, did)
    const repo = await Repo.create(new MemoryBlockstore(), did, key)
    const actor = { did, handle, key, repo }
    this.emit('#identity', { did, handle })
    this.emit('#account', { did, active: true })
    await this.sync(actor)
    return actor
  }

  async sync(actor: FixtureActor) {
    const bytes = await actor.repo.storage.getBytes(actor.repo.cid)
    if (!bytes) throw new Error('Fixture commit block missing')
    const blocks = await blocksToCarFile(
      actor.repo.cid,
      new BlockMap([{ cid: actor.repo.cid, bytes }]),
    )
    this.emit('#sync', { did: actor.did, rev: actor.repo.commit.rev, blocks })
  }

  async write(
    actor: FixtureActor,
    writes: FixtureWrite[],
    mutate?: (frame: LexMap) => void,
  ) {
    const ops: RecordWriteOp[] = writes.map((write) => {
      ensureValidNsid(write.collection)
      const action = write.action ?? WriteOpAction.Create
      const rkey = write.rkey ?? TID.nextStr()
      if (action === WriteOpAction.Delete)
        return { action, collection: write.collection, rkey }
      if (!write.record) throw new Error('Fixture write requires a record')
      return {
        action,
        collection: write.collection,
        rkey,
        record: write.record,
      }
    })
    const prevData = actor.repo.commit.data
    const commit = await actor.repo.formatCommit(ops, actor.key)
    const blocks = await blocksToCarFile(
      commit.cid,
      new BlockMap()
        .addBlocks(commit.newBlocks)
        .addBlocks(commit.relevantBlocks),
    )
    const refs = await Promise.all(
      ops.map(async (op) => ({
        uri: AtUri.make(actor.did, op.collection, op.rkey),
        cid:
          op.action === WriteOpAction.Delete
            ? null
            : await cidForRecord(op.record),
        action: op.action,
        path: formatDataKey(op.collection, op.rkey),
      })),
    )
    actor.repo = await actor.repo.applyCommit(commit)
    const body: LexMap = {
      repo: actor.did,
      commit: commit.cid,
      rev: commit.rev,
      since: commit.since,
      blocks,
      ops: refs.map(({ action, path, cid }) => ({ action, path, cid })),
      prevData,
      blobs: [],
      rebase: false,
      tooBig: false,
    }
    mutate?.(body)
    this.emit('#commit', body)
    return refs as Array<{
      uri: AtUri
      cid: Cid | null
      action: WriteOpAction
      path: string
    }>
  }

  async [Symbol.asyncDispose]() {
    await this.cleanup.disposeAsync()
  }
}

class FixtureDidResolver extends DidResolver {
  constructor(private readonly docs: Map<string, DidDocument>) {
    super({})
  }
  override async resolveNoCheck(did: string) {
    return this.docs.get(did) ?? null
  }
}

class FixtureHandleResolver extends HandleResolver {
  constructor(private readonly dids: Map<string, DidString>) {
    super()
  }
  override async resolve(handle: string) {
    return this.dids.get(handle)
  }
}
