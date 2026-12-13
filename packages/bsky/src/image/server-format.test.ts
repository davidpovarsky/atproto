import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import express from 'express'
import createError from 'http-errors'
import sharp from 'sharp'
import { assert, describe, expect, test, vi } from 'vitest'
import { cidForRawHash } from '@atproto/lex-data'
import * as blobResolver from '../api/blob-resolver.js'
import type { AppContext } from '../context.js'
import { handler as errorHandler } from '../error.js'
import { ImageProcessingServerInvalidator } from './invalidator.js'
import { BlobDiskCache, createMiddleware } from './server.js'

const DID = 'did:plc:abcdefghijklmnopqrstuvwx'

const it = test.extend('imageServer', async ({}, { onCleanup }) => {
  await using stack = new AsyncDisposableStack()
  const directory = await mkdtemp(join(tmpdir(), 'bsky-image-format-'))
  stack.defer(() => rm(directory, { recursive: true, force: true }))
  const image = await sharp({
    create: {
      width: 8,
      height: 8,
      channels: 3,
      background: { r: 25, g: 90, b: 175 },
    },
  })
    .png()
    .toBuffer()
  const cid = cidForRawHash(createHash('sha256').update(image).digest())
  const source = stack.use(vi.spyOn(blobResolver, 'streamBlob'))
  source.mockImplementation(async (_ctx, options, factory) => {
    expect(options.did).toBe(DID)
    expect(options.cid).toBe(cid.toString())
    await pipeline(
      Readable.from([image]),
      factory(
        {
          statusCode: 200,
          headers: { 'content-type': 'image/png' },
          opaque: null,
          context: {},
        },
        {
          did: DID,
          cid,
          url: new URL('https://pds.example.test/blob'),
          method: 'GET',
        },
      ),
    )
    return undefined
  })
  const writes = stack.use(vi.spyOn(BlobDiskCache.prototype, 'put'))
  const ctx = { cfg: { blobCacheLocation: directory } } as AppContext
  const app = express()
  app.use(createMiddleware(ctx, { prefix: '/img/' }))
  app.use(errorHandler)
  const server = stack.use(createServer(app))
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const { port } = server.address() as AddressInfo
  const path = `/avatar/plain/${DID}/${cid}`
  const origin = `http://127.0.0.1:${port}`
  const cleanup = stack.move()
  onCleanup(() => cleanup.disposeAsync())
  return {
    cid,
    directory,
    path,
    source,
    writes,
    async read(format?: 'jpeg' | 'webp') {
      const response = await fetch(
        origin + '/img' + path + (format ? '@' + format : ''),
      )
      const bytes = Buffer.from(await response.arrayBuffer())
      return { response, bytes }
    },
    async waitForWrites(count: number) {
      await vi.waitFor(() => expect(writes).toHaveBeenCalledTimes(count))
      await Promise.all(writes.mock.results.map((result) => result.value))
    },
  }
})

describe(createMiddleware, () => {
  it.for([
    ['webp', 'jpeg'],
    ['jpeg', 'webp'],
  ] as const)(
    'keeps %s and %s response bytes separate in the disk cache',
    async (formats, { imageServer }) => {
      const retained = new Map<string, Buffer>()
      for (const [index, format] of formats.entries()) {
        const { response, bytes } = await imageServer.read(format)
        expect(response.status).toBe(200)
        expect(response.headers.get('content-type')).toBe('image/' + format)
        expect((await sharp(bytes).metadata()).format).toBe(format)
        expect(response.headers.get('x-cache')).toBe('miss')
        retained.set(format, bytes)
        await imageServer.waitForWrites(index + 1)
      }
      for (const format of formats) {
        const { response, bytes } = await imageServer.read(format)
        expect(response.status).toBe(200)
        expect(response.headers.get('x-cache')).toBe('hit')
        expect(response.headers.get('content-type')).toBe('image/' + format)
        expect(bytes).toEqual(retained.get(format))
      }
      expect(imageServer.source).toHaveBeenCalledTimes(2)
    },
  )

  it('reuses the default WebP representation for an explicit WebP request', async ({
    imageServer,
  }) => {
    const first = await imageServer.read()
    expect(first.response.status).toBe(200)
    expect((await sharp(first.bytes).metadata()).format).toBe('webp')
    await imageServer.waitForWrites(1)
    const second = await imageServer.read('webp')
    expect(second.response.status).toBe(200)
    expect(second.response.headers.get('x-cache')).toBe('hit')
    expect(second.bytes).toEqual(first.bytes)
    expect(imageServer.source).toHaveBeenCalledOnce()
  })

  it('invalidates every encoded representation and the legacy cache entry', async ({
    imageServer,
  }) => {
    for (const format of ['webp', 'jpeg'] as const) {
      const { response } = await imageServer.read(format)
      expect(response.status).toBe(200)
      await imageServer.waitForWrites(imageServer.source.mock.calls.length)
    }
    const cache = new BlobDiskCache(imageServer.directory)
    const legacy = [DID, imageServer.cid, 'avatar'].join('::')
    await cache.put(legacy, Readable.from([Buffer.from('legacy')]))
    await cache.put('unrelated', Readable.from([Buffer.from('keep')]))
    await new ImageProcessingServerInvalidator(cache).invalidate(DID, [
      imageServer.path,
    ])
    imageServer.source.mockImplementation(async () => {
      throw createError(404, 'Blob not found')
    })
    for (const format of ['webp', 'jpeg'] as const) {
      expect((await imageServer.read(format)).response.status).toBe(404)
    }
    await expect(cache.get(legacy)).rejects.toThrow()
    await using remaining = await cache.get('unrelated')
    assert(remaining.size > 0)
  })
})
