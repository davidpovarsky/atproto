import { Router } from 'express'
import { lexicons } from '@atproto/api'
import { MethodNotImplementedError, createServer } from '@atproto/xrpc-server'
import type { AuthenticateChatRequest } from './chat.ts'

export type CourierOptions = {
  url: string
  apiKey?: string
  httpVersion?: '1.1' | '2'
}

/** Validates operator configuration without including its values in errors. */
export function validateCourierOptions(options?: CourierOptions): void {
  if (!options) return
  let url: URL
  try {
    url = new URL(options.url)
  } catch {
    throw new Error('Invalid BSKY_COURIER_URL')
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error('Invalid BSKY_COURIER_URL')
  if (
    options.httpVersion !== undefined &&
    options.httpVersion !== '1.1' &&
    options.httpVersion !== '2'
  )
    throw new Error('Invalid BSKY_COURIER_HTTP_VERSION')
  if (options.apiKey && /[\r\n]/.test(options.apiKey))
    throw new Error('Invalid BSKY_COURIER_API_KEY')
}

/** Uses the upstream Courier settings only when an operator supplies a URL. */
export function readCourierOptions(
  env: NodeJS.ProcessEnv = process.env,
): CourierOptions | undefined {
  const url = env.BSKY_COURIER_URL
  if (!url) return undefined
  const options = {
    url,
    apiKey: env.BSKY_COURIER_API_KEY || undefined,
    httpVersion: (env.BSKY_COURIER_HTTP_VERSION || '2') as '1.1' | '2',
  }
  validateCourierOptions(options)
  return options
}

/** Refuses unavailable push registration; configured Courier uses upstream. */
export function createPushAvailabilityRouter(
  configured: boolean,
  authenticate: AuthenticateChatRequest,
): Router {
  const router = Router()
  if (configured) return router
  const methods = new Set([
    'app.bsky.notification.registerPush',
    'app.bsky.notification.unregisterPush',
  ])
  const paths = [...methods].map((method) => `/xrpc/${method}`)
  const server = createServer(
    [...lexicons]
      .filter((doc) => methods.has(doc.id))
      .map((doc) => structuredClone(doc)),
    { payload: { jsonLimit: 100 * 1024 } },
  )
  for (const method of methods) {
    server.method(method, {
      auth: async ({ req }) => ({
        credentials: { did: await authenticate(req) },
      }),
      handler: async () => {
        throw new MethodNotImplementedError(
          'This service is not configured to support push token registration.',
        )
      },
    })
  }
  // @NOTE Match the upstream Express route semantics, including casing, so an
  // alternate accepted spelling cannot reach its unavailable no-op handler.
  router.all(paths, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    return server.router(req, res, next)
  })
  return router
}
