import type { Request } from 'express'
import { AppBskyEmbedRecord } from '@atproto/api'
import type { AppContext } from '@atproto/bsky'
import {
  AtUri,
  type AtUriString,
  type DidString,
  isValidDid,
} from '@atproto/syntax'

// Symbols never enter JSON. Untrusted/stored embed data must pass through the
// viewer's actual AppView presentation before it becomes a protocol embed view.
export const CHAT_RAW_EMBED = Symbol('torah.chat.rawEmbed')

type Holder = Record<string | symbol, unknown>
export type ChatPresentation = {
  prepare(embeds: unknown[], signal?: AbortSignal): Promise<void>
  present<T>(body: T, signal?: AbortSignal): Promise<T>
  applyPrepared<T>(body: T): T
}
export type ChatPresentationFactory = (
  req: Request,
  did: string,
  signal?: AbortSignal,
) => ChatPresentation

const viewKeys = [
  'message',
  'messages',
  'lastMessage',
  'convo',
  'convos',
  'requests',
  'items',
  'logs',
  'replyTo',
]

function holders(body: unknown): Holder[] {
  const found: Holder[] = []
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    const object = value as Holder
    if (CHAT_RAW_EMBED in object) found.push(object)
    for (const key of viewKeys) visit(object[key])
  }
  visit(body)
  return found
}

/** Accept only an identifiable post reference, never a sender-supplied view. */
function referenceUri(raw: unknown): AtUriString | undefined {
  let uri: string | undefined
  if (
    AppBskyEmbedRecord.isMain(raw) &&
    AppBskyEmbedRecord.validateMain(raw).success
  ) {
    uri = (raw as AppBskyEmbedRecord.Main).record.uri
  } else if (
    AppBskyEmbedRecord.isView(raw) &&
    AppBskyEmbedRecord.validateView(raw).success
  ) {
    // Older unvalidated chat data may contain a cached view. Resolve its URI
    // anew for this viewer; do not trust its body, author, labels or block state.
    const record = (raw as AppBskyEmbedRecord.View).record
    if ('uri' in record && typeof record.uri === 'string') uri = record.uri
  }
  if (!uri) return
  const parsed = new AtUri(uri)
  if (parsed.collection !== 'app.bsky.feed.post' || !parsed.rkey) return
  return uri as AtUriString
}

/** Use only the existing local AppView dataplane and viewer moderation. */
export function createChatPresentationFactory(
  ctx: AppContext,
): ChatPresentationFactory {
  return (req, did, requestSignal = new AbortController().signal) => {
    const labelers = ctx.reqLabelers(req)
    const cache = new Map<string, AppBskyEmbedRecord.View>()
    const touch = (uri: string, view: AppBskyEmbedRecord.View) => {
      cache.delete(uri)
      cache.set(uri, view)
      while (cache.size > 256) cache.delete(cache.keys().next().value!)
    }
    const prepare = async (raw: unknown[], signal?: AbortSignal) => {
      const operationSignal = signal
        ? AbortSignal.any([requestSignal, signal])
        : requestSignal
      operationSignal.throwIfAborted()
      const uris = [
        ...new Set(
          raw
            .map(referenceUri)
            .filter((uri): uri is AtUriString => uri !== undefined),
        ),
      ]
      if (uris.length > 200)
        throw new Error('Chat presentation page exceeds its bound')
      const missing: AtUriString[] = []
      for (const uri of uris) {
        const previous = cache.get(uri)
        if (previous) touch(uri, previous)
        else missing.push(uri)
      }
      if (!missing.length) return
      // The official Hydrator's public constructor is reused with a request-
      // scoped RPC client; never mutate the shared AppView client's options.
      type Hydrator = AppContext['hydrator']
      type RpcOptions = NonNullable<
        Parameters<Hydrator['dataplane']['getActors']>[1]
      >
      const client = new Proxy(ctx.hydrator.dataplane, {
        get(target, key) {
          const method = Reflect.get(target, key)
          if (typeof method !== 'function') return method
          return (input: unknown, options?: RpcOptions) => {
            operationSignal.throwIfAborted()
            return Reflect.apply(method, target, [
              input,
              {
                ...options,
                signal: options?.signal
                  ? AbortSignal.any([operationSignal, options.signal])
                  : operationSignal,
                timeoutMs: Math.min(options?.timeoutMs ?? 15_000, 15_000),
              },
            ])
          }
        },
      })
      const HydratorClass = ctx.hydrator.constructor as new (
        dataplane: Hydrator['dataplane'],
        labelers: DidString[],
        config: Hydrator['config'],
      ) => Hydrator
      const hydrator = new HydratorClass(
        client,
        [...ctx.hydrator.serviceLabelers] as DidString[],
        ctx.hydrator.config,
      )
      const context = await hydrator.createContext({
        viewer: did as DidString,
        labelers,
      })
      // At most two references per message and at most 100 messages per page.
      // Process small chunks serially to bound dataplane fanout.
      for (let offset = 0; offset < missing.length; offset += 25) {
        const batch = missing.slice(offset, offset + 25)
        const resolved = await Promise.all(
          batch.map(async (uri) => {
            const parsed = new AtUri(uri)
            return isValidDid(parsed.host) ? uri : hydrator.resolveUri(uri)
          }),
        )
        const indexed = resolved.filter((uri) =>
          isValidDid(new AtUri(uri).host),
        )
        const state = await hydrator.hydratePosts(
          indexed.map((uri) => ({ uri })),
          context,
          undefined,
          { skipExternalHydration: true },
        )
        for (let index = 0; index < batch.length; index++) {
          const original = batch[index]
          const uri = resolved[index]
          const author = new AtUri(uri).host
          if (!isValidDid(author)) {
            touch(original, ctx.views.embedNotFound(original))
          } else if (ctx.views.viewerBlockExists(author, state)) {
            touch(original, ctx.views.embedBlocked(uri, state))
          } else {
            const record = ctx.views.embedPostView(uri, state, 1)
            touch(
              original,
              record
                ? { $type: 'app.bsky.embed.record#view', record }
                : ctx.views.embedNotFound(uri),
            )
          }
        }
      }
    }
    const applyPrepared = <T>(body: T): T => {
      for (const holder of holders(body)) {
        const uri = referenceUri(holder[CHAT_RAW_EMBED])
        if (!uri) continue
        const view = cache.get(uri)
        if (!view)
          throw new Error('Chat embed was not prepared before mutation')
        holder.embed = view
      }
      return body
    }
    return {
      prepare,
      applyPrepared,
      async present<T>(body: T, signal?: AbortSignal): Promise<T> {
        await prepare(
          holders(body).map((holder) => holder[CHAT_RAW_EMBED]),
          signal,
        )
        return applyPrepared(body)
      },
    }
  }
}
