import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { describe, expect, test } from 'vitest'
import type { AppContext } from '@atproto/bsky'
import { type Keypair, P256Keypair, Secp256k1Keypair } from '@atproto/crypto'
import {
  AuthRequiredError,
  createServer as createXrpcServer,
  createServiceJwt,
} from '@atproto/xrpc-server'
import registerPush from '../../../packages/bsky/dist/api/app/bsky/notification/registerPush.js'
import unregisterPush from '../../../packages/bsky/dist/api/app/bsky/notification/unregisterPush.js'
import { AuthVerifier } from '../../../packages/bsky/dist/auth/verifier.js'
import {
  authWithApiKey,
  createCourierClient,
} from '../../../packages/bsky/dist/courier.js'
import { Service } from '../../../packages/bsky/dist/proto/courier_connect.js'
import type { expressConnectMiddleware as officialConnectMiddleware } from '../../../packages/bsky/node_modules/@connectrpc/connect-express/dist/esm/index.js'
import { createChatAuthenticator } from '../dist/chat-auth.js'
import {
  createPushAvailabilityRouter,
  readCourierOptions,
} from '../dist/push.js'
import { startTorahAppView } from '../dist/runtime.js'

// @NOTE Reuse the exact official server transport already shipped by bsky.
// This receiver records synthetic registration only; it cannot deliver pushes.
const requireBsky = createRequire(import.meta.resolve('@atproto/bsky'))
const { expressConnectMiddleware } = requireBsky(
  '@connectrpc/connect-express',
) as { expressConnectMiddleware: typeof officialConnectMiddleware }

const A = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa'
const B = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb'
const ALTERNATE = 'did:web:push.fixture.test'
const methods = [
  'app.bsky.notification.registerPush',
  'app.bsky.notification.unregisterPush',
] as const
const syntheticToken = 'synthetic-local-token-not-a-device-token'
const fixtureApiKey = 'synthetic-local-courier-key'

async function startFixture(
  courier: 'absent' | 'ready' | 'failing' = 'absent',
) {
  await using stack = new AsyncDisposableStack()
  const keys = new Map<string, Keypair>([
    [A, await P256Keypair.create()],
    [B, await Secp256k1Keypair.create()],
  ])
  const ownDid = (await Secp256k1Keypair.create()).did() as `did:key:${string}`
  const verifier = new AuthVerifier(
    {
      async getIdentityByDid({ did }: { did: string }) {
        const key = keys.get(did)
        if (!key) throw new AuthRequiredError('Unknown fixture identity')
        const method = {
          Type: 'Multikey',
          PublicKeyMultibase: key.did().slice('did:key:'.length),
        }
        return {
          keys: Buffer.from(
            JSON.stringify({ atproto: method, atproto_label: method }),
          ),
        }
      },
    } as unknown as ConstructorParameters<typeof AuthVerifier>[0],
    {
      ownDid,
      alternateAudienceDids: [ALTERNATE],
      modServiceDid: ownDid,
      adminPasses: [],
    },
  )
  const calls: Array<{
    method: string
    did: string
    token: string
    platform: number
    appId: string
    ageRestricted?: boolean
    authorization: string | null
  }> = []
  let notificationCalls = 0
  let courierClient: AppContext['courierClient']
  if (courier !== 'absent') {
    const receiver = express()
    receiver.use(
      expressConnectMiddleware({
        routes(router) {
          router.service(Service, {
            async registerDeviceToken(request, context) {
              calls.push({
                method: 'register',
                did: request.did,
                token: request.token,
                platform: request.platform,
                appId: request.appId,
                ageRestricted: request.ageRestricted,
                authorization: context.requestHeader.get('authorization'),
              })
              if (courier === 'failing') throw new Error('Fixture unavailable')
              return {}
            },
            async unregisterDeviceToken(request, context) {
              calls.push({
                method: 'unregister',
                did: request.did,
                token: request.token,
                platform: request.platform,
                appId: request.appId,
                authorization: context.requestHeader.get('authorization'),
              })
              if (courier === 'failing') throw new Error('Fixture unavailable')
              return {}
            },
            async pushNotifications() {
              notificationCalls++
              throw new Error(
                'Notification delivery is forbidden in this fixture',
              )
            },
          })
        },
      }),
    )
    const server = stack.use(createServer(receiver))
    stack.defer(() => server.closeAllConnections())
    await once(server.listen(0, '127.0.0.1'), 'listening')
    courierClient = createCourierClient({
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      httpVersion: '1.1',
      nodeOptions: { rejectUnauthorized: true },
      interceptors: [authWithApiKey(fixtureApiKey)],
    })
  }
  const app = express()
  app.use(
    createPushAvailabilityRouter(
      Boolean(courierClient),
      createChatAuthenticator(verifier),
    ),
  )
  const upstream = createXrpcServer()
  const context = { authVerifier: verifier, courierClient } as AppContext
  registerPush(upstream, context)
  unregisterPush(upstream, context)
  app.use(upstream.router)
  app.get('/unrelated-public-route', (_req, res) => res.json({ public: true }))
  const server = stack.use(createServer(app))
  stack.defer(() => server.closeAllConnections())
  await once(server.listen(0, '127.0.0.1'), 'listening')
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const cleanup = stack.move()
  return {
    url,
    ownDid,
    calls,
    get notificationCalls() {
      return notificationCalls
    },
    async request(
      method: string,
      options: {
        did?: string
        aud?: string
        lxm?: string
        anonymous?: boolean
        input?: Record<string, unknown>
      } = {},
    ) {
      const did = options.did ?? A
      const bearer = options.anonymous
        ? undefined
        : await createServiceJwt({
            iss: did,
            aud: options.aud ?? ownDid,
            lxm: options.lxm ?? method,
            keypair: keys.get(did.split('#')[0])!,
          })
      const response = await fetch(`${url}/xrpc/${method}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify({
          serviceDid: options.aud ?? ownDid,
          token: syntheticToken,
          platform: 'ios',
          appId: 'test.torah.synthetic',
          ...options.input,
        }),
      })
      const text = await response.text()
      return {
        status: response.status,
        headers: response.headers,
        body: text ? JSON.parse(text) : undefined,
      }
    },
    [Symbol.asyncDispose]() {
      return cleanup.disposeAsync()
    },
  }
}

describe('explicit Courier configuration', () => {
  test.each([{}, { BSKY_COURIER_API_KEY: fixtureApiKey }])(
    'has no implicit public or local delivery destination: %j',
    (env) => expect(readCourierOptions(env)).toBeUndefined(),
  )
  test('uses upstream settings with HTTP/2 as the default', () => {
    expect(
      readCourierOptions({ BSKY_COURIER_URL: 'https://courier.fixture.test' }),
    ).toEqual({
      url: 'https://courier.fixture.test',
      apiKey: undefined,
      httpVersion: '2',
    })
  })
  test('preserves an explicit internal endpoint and does not accept a TLS bypass', () => {
    expect(
      readCourierOptions({
        BSKY_COURIER_URL: 'http://127.0.0.1:12345/prefix',
        BSKY_COURIER_API_KEY: fixtureApiKey,
        BSKY_COURIER_HTTP_VERSION: '1.1',
        BSKY_COURIER_IGNORE_BAD_TLS: 'true',
      }),
    ).toEqual({
      url: 'http://127.0.0.1:12345/prefix',
      apiKey: fixtureApiKey,
      httpVersion: '1.1',
    })
  })
  test.each([
    'not-a-url',
    'ftp://courier.fixture.test',
    'https://user:synthetic-secret@courier.fixture.test',
    'https://courier.fixture.test?synthetic-secret=1',
    'https://courier.fixture.test#synthetic-secret',
  ])('rejects unsafe URL configuration without reflecting it: %s', (url) => {
    expect(() => readCourierOptions({ BSKY_COURIER_URL: url })).toThrow(
      'Invalid BSKY_COURIER_URL',
    )
  })
  test.each(['3', '1', '2\n'])(
    'rejects an unsupported HTTP version %j',
    (value) => {
      expect(() =>
        readCourierOptions({
          BSKY_COURIER_URL: 'https://courier.fixture.test',
          BSKY_COURIER_HTTP_VERSION: value,
        }),
      ).toThrow('Invalid BSKY_COURIER_HTTP_VERSION')
    },
  )
  test('rejects invalid header content without reflecting the API key', () => {
    expect(() =>
      readCourierOptions({
        BSKY_COURIER_URL: 'https://courier.fixture.test',
        BSKY_COURIER_API_KEY: 'synthetic-secret\r\ninvalid',
      }),
    ).toThrow('Invalid BSKY_COURIER_API_KEY')
  })
  test('rejects invalid direct options before allocating runtime resources', async () => {
    await expect(
      startTorahAppView({
        dbUrl: 'must-not-be-used',
        publicUrl: 'must-not-be-used',
        repoProvider: 'must-not-be-used',
        signingKeyHex: 'must-not-be-used',
        adminPassword: 'synthetic',
        bsyncApiKey: 'synthetic',
        plcUrl: 'must-not-be-used',
        courier: { url: 'invalid' },
      }),
    ).rejects.toThrow('Invalid BSKY_COURIER_URL')
  })
})

describe('unavailable push registration', () => {
  test.each(methods)(
    '%s preserves refusal under upstream route matching',
    async (method) => {
      await using fixture = await startFixture()
      const result = await fixture.request(method.toLowerCase())
      expect(result.status).toBe(501)
      expect(result.body.error).toBe('MethodNotImplemented')
      expect(fixture.calls).toEqual([])
    },
  )
  test.each(methods)(
    '%s returns a typed refusal for an authenticated account',
    async (method) => {
      await using fixture = await startFixture()
      const result = await fixture.request(method, { did: B })
      expect(result.status).toBe(501)
      expect(result.body.error).toBe('MethodNotImplemented')
      expect(result.headers.get('cache-control')).toBe('no-store')
      expect(JSON.stringify(result.body)).not.toContain(syntheticToken)
      expect(fixture.calls).toEqual([])
      expect(fixture.notificationCalls).toBe(0)
    },
  )
  test.each(methods)(
    '%s still requires signed authentication',
    async (method) => {
      await using fixture = await startFixture()
      const result = await fixture.request(method, { anonymous: true })
      expect(result.status).toBe(401)
      expect(fixture.calls).toEqual([])
    },
  )
  test.each([
    { name: 'wrong audience', aud: 'did:web:other.fixture.test' },
    { name: 'wrong method', lxm: 'app.bsky.feed.getTimeline' },
    { name: 'labeler issuer', did: `${A}#atproto_labeler` },
  ])(
    'rejects $name before reporting capability',
    async ({ name: _name, ...options }) => {
      await using fixture = await startFixture()
      expect((await fixture.request(methods[0], options)).status).toBe(401)
      expect(fixture.calls).toEqual([])
    },
  )
  test('retains pinned input validation and bounds the unneeded body', async () => {
    await using fixture = await startFixture()
    expect(
      (await fixture.request(methods[0], { input: { token: null } })).status,
    ).toBe(400)
    expect(
      (
        await fixture.request(methods[0], {
          input: { token: 'x'.repeat(101 * 1024) },
        })
      ).status,
    ).toBe(413)
    expect(fixture.calls).toEqual([])
  })
  test('passes unrelated routes through', async () => {
    await using fixture = await startFixture()
    const result = await fetch(`${fixture.url}/unrelated-public-route`)
    expect(result.status).toBe(200)
    expect(await result.json()).toEqual({ public: true })
  })
})

describe('configured upstream Courier registration', () => {
  test.each([
    { platform: 'ios', enumValue: 1, did: A },
    { platform: 'android', enumValue: 2, did: B },
    { platform: 'web', enumValue: 3, did: A },
  ])(
    'preserves $platform registration and removal through official Connect transport',
    async ({ platform, enumValue, did }) => {
      await using fixture = await startFixture('ready')
      for (const method of methods) {
        const result = await fixture.request(method, {
          did,
          aud: ALTERNATE,
          input: { platform, ageRestricted: true },
        })
        expect(result.status).toBe(200)
      }
      expect(fixture.calls).toEqual([
        {
          method: 'register',
          did,
          token: syntheticToken,
          platform: enumValue,
          appId: 'test.torah.synthetic',
          ageRestricted: true,
          authorization: `Bearer ${fixtureApiKey}`,
        },
        {
          method: 'unregister',
          did,
          token: syntheticToken,
          platform: enumValue,
          appId: 'test.torah.synthetic',
          authorization: `Bearer ${fixtureApiKey}`,
        },
      ])
      expect(fixture.notificationCalls).toBe(0)
    },
  )
  test.each([
    { name: 'service audience mismatch', input: { serviceDid: ALTERNATE } },
    { name: 'unknown platform', input: { platform: 'unsupported' } },
    { name: 'missing token', input: { token: null } },
  ])(
    'retains upstream $name rejection without forwarding',
    async ({ input }) => {
      await using fixture = await startFixture('ready')
      for (const method of methods)
        expect((await fixture.request(method, { input })).status).toBe(400)
      expect(fixture.calls).toEqual([])
    },
  )
  test('retains upstream method-scoped authentication', async () => {
    await using fixture = await startFixture('ready')
    expect(
      (await fixture.request(methods[0], { lxm: methods[1] })).status,
    ).toBe(401)
    expect(fixture.calls).toEqual([])
  })
  test.each(methods)(
    '%s does not hide an actual Courier failure',
    async (method) => {
      await using fixture = await startFixture('failing')
      expect((await fixture.request(method)).status).toBe(500)
      expect(fixture.calls).toHaveLength(1)
      expect(fixture.notificationCalls).toBe(0)
    },
  )
})
